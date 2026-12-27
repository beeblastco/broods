// broods-desktop: fast screen capture, Accessibility tree, mouse and keyboard for `broods machine --computer`.
//
// One JSON request per line on stdin, one JSON reply per line on stdout.
// Coordinates are screenshot pixels: the main display scaled to fit MAX_SHOT_EDGE.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import IOKit.pwr_mgt
import ScreenCaptureKit
import UniformTypeIdentifiers

let MAX_SHOT_EDGE: CGFloat = 1280
let MAX_PNG_BYTES = 500 * 1024
let JPEG_QUALITY = 0.85
let TYPING_DELAY_US: UInt32 = 12_000
let CLICK_DELAY_US: UInt32 = 60_000
let OPEN_APP_TIMEOUT_S = 10.0
let WAIT_POLL_US: UInt32 = 150_000
let CHANGE_THRESHOLD = 0.015
let MAX_AX_DEPTH = 12
let MAX_AX_ELEMENTS = 80
let BROODS_EVENT_TAG: Int64 = 0x4252_4F4F_4453
let OVERRIDE_WINDOW_S = 6.0
let OVERRIDE_MOVE_PT: CGFloat = 24.0
let DOUBLE_ESC_WINDOW_S = 0.5

let DEFAULT_BLOCKED_APPS: Set<String> = [
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.bitwarden.desktop",
  "com.apple.Passwords",
  "com.apple.keychainaccess",
  "com.apple.systempreferences",
]

struct Request: Decodable {
  let id: String?
  let action: String
  let coordinate: [Double]?
  let startCoordinate: [Double]?
  let element: String?
  let text: String?
  let scrollDirection: String?
  let scrollAmount: Double?
  let duration: Double?
  let region: [Double]?
  let repeatCount: Int?
  let request: Bool?
  let actions: [Request]?

  enum CodingKeys: String, CodingKey {
    case id, action, coordinate, element, text, duration, region, request, actions
    case startCoordinate = "start_coordinate"
    case scrollDirection = "scroll_direction"
    case scrollAmount = "scroll_amount"
    case repeatCount = "repeat"
  }
}

struct Reply: Encodable {
  let id: String
  var text: String? = nil
  var image: EncodedImage? = nil
  var app: String? = nil
  var error: String? = nil
  var display: Display? = nil
  var permissions: Permissions? = nil
}

struct EncodedImage: Encodable {
  let data: String
  let mediaType: String
}

struct Display: Encodable {
  let width: Int
  let height: Int
  let scale: Double
}

struct Permissions: Encodable {
  let screenRecording: Bool
  let accessibility: Bool
}

struct ActionError: Error {
  let message: String
}

struct IndexedElement {
  let ref: String
  let element: AXUIElement
  let role: String
  let label: String
  let center: CGPoint
}

// xdotool key names to macOS virtual key codes (ANSI US layout).
let KEY_CODES: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
  "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
  "3": 20, "4": 21, "6": 22, "5": 23, "equal": 24, "=": 24, "9": 25, "7": 26,
  "minus": 27, "-": 27, "8": 28, "0": 29, "bracketright": 30, "]": 30, "o": 31,
  "u": 32, "bracketleft": 33, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37,
  "j": 38, "apostrophe": 39, "'": 39, "k": 40, "semicolon": 41, ";": 41,
  "backslash": 42, "\\": 42, "comma": 43, ",": 43, "slash": 44, "/": 44, "n": 45,
  "m": 46, "period": 47, ".": 47, "tab": 48, "space": 49, "grave": 50, "`": 50,
  "backspace": 51, "delete": 51, "escape": 53, "esc": 53, "super": 55, "cmd": 55,
  "command": 55, "meta": 55, "shift": 56, "caps_lock": 57, "alt": 58, "option": 58,
  "ctrl": 59, "control": 59, "f17": 64, "kp_decimal": 65, "kp_multiply": 67,
  "kp_add": 69, "kp_divide": 75, "kp_enter": 76, "kp_subtract": 78, "kp_equal": 81,
  "kp_0": 82, "kp_1": 83, "kp_2": 84, "kp_3": 85, "kp_4": 86, "kp_5": 87, "kp_6": 88,
  "kp_7": 89, "kp_8": 91, "kp_9": 92, "f5": 96, "f6": 97, "f7": 98, "f3": 99,
  "f8": 100, "f9": 101, "f11": 103, "f13": 105, "f14": 107, "f10": 109, "f12": 111,
  "f15": 113, "help": 114, "insert": 114, "home": 115, "prior": 116, "page_up": 116,
  "kp_delete": 117, "f4": 118, "end": 119, "f2": 120, "next": 121, "page_down": 121,
  "f1": 122, "left": 123, "right": 124, "down": 125, "up": 126,
]
let MODIFIER_FLAGS: [String: CGEventFlags] = [
  "shift": .maskShift, "ctrl": .maskControl, "control": .maskControl,
  "alt": .maskAlternate, "option": .maskAlternate, "super": .maskCommand,
  "cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand,
]
let INTERACTIVE_ROLES: Set<String> = [
  "AXButton", "AXCheckBox", "AXComboBox", "AXLink", "AXMenuButton", "AXMenuItem",
  "AXPopUpButton", "AXRadioButton", "AXSearchField", "AXSlider", "AXStaticText",
  "AXTab", "AXTextArea", "AXTextField", "AXToggle",
]

// --- runtime config & shared guard state ------------------------------------

struct Config {
  var blockedApps: Set<String> = DEFAULT_BLOCKED_APPS
  var overlay: Bool = true
}

func parseArgs() -> Config {
  var config = Config()
  let args = Array(CommandLine.arguments.dropFirst())
  var index = 0
  while index < args.count {
    switch args[index] {
    case "--no-overlay":
      config.overlay = false
    case "--deny-apps":
      if index + 1 < args.count {
        index += 1
        for entry in args[index].split(separator: ",") {
          let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty { config.blockedApps.insert(trimmed) }
        }
      }
    case "--allow-apps":
      if index + 1 < args.count {
        index += 1
        for entry in args[index].split(separator: ",") {
          let trimmed = entry.trimmingCharacters(in: .whitespacesAndNewlines)
          if trimmed == "*" {
            config.blockedApps.removeAll()
          } else if !trimmed.isEmpty {
            config.blockedApps.remove(trimmed)
          }
        }
      }
    default:
      break
    }
    index += 1
  }
  return config
}

let CONFIG = parseArgs()

final class GuardState {
  private let lock = NSLock()
  private var paused = false
  private var activeUntil = Date.distantPast
  private var lastPhysicalPoint: CGPoint?
  private var lastEscAt = Date.distantPast

  func isPaused() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return paused
  }

  func markActive() {
    lock.lock()
    activeUntil = Date().addingTimeInterval(OVERRIDE_WINDOW_S)
    lastPhysicalPoint = nil
    lock.unlock()
  }

  func resume() {
    lock.lock()
    paused = false
    lastPhysicalPoint = nil
    lock.unlock()
    if CONFIG.overlay {
      DispatchQueue.main.async { OverlayPill.shared.hide() }
    }
  }

  func pauseByUser() {
    lock.lock()
    let already = paused
    paused = true
    lock.unlock()
    if !already && CONFIG.overlay {
      DispatchQueue.main.async { OverlayPill.shared.showPaused() }
    }
  }

  func handlePhysicalEvent(type: CGEventType, location: CGPoint, keyCode: Int64) {
    lock.lock()
    let active = Date() < activeUntil
    if !active || paused {
      lock.unlock()
      return
    }
    var shouldPause = false
    if type == .leftMouseDown || type == .rightMouseDown {
      shouldPause = true
    } else if type == .mouseMoved {
      if let previous = lastPhysicalPoint {
        let distance = hypot(location.x - previous.x, location.y - previous.y)
        if distance >= OVERRIDE_MOVE_PT { shouldPause = true }
      } else {
        lastPhysicalPoint = location
      }
    } else if type == .keyDown && keyCode == 53 {
      let now = Date()
      if now.timeIntervalSince(lastEscAt) <= DOUBLE_ESC_WINDOW_S {
        shouldPause = true
      }
      lastEscAt = now
    }
    if shouldPause { paused = true }
    lock.unlock()
    if shouldPause && CONFIG.overlay {
      DispatchQueue.main.async { OverlayPill.shared.showPaused() }
    }
  }
}

let GUARD = GuardState()

// --- presence overlay pill --------------------------------------------------

final class OverlayPill: NSObject {
  static let shared = OverlayPill()
  private var panel: NSPanel?
  private let label = NSTextField(labelWithString: "")
  private let resumeButton = NSButton(title: "Resume", target: nil, action: nil)
  private var hideWork: DispatchWorkItem?

  private func ensurePanel() -> NSPanel {
    if let existing = panel { return existing }
    let width: CGFloat = 290
    let height: CGFloat = 32
    let screenFrame = NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1280, height: 800)
    let rect = CGRect(
      x: screenFrame.midX - width / 2,
      y: screenFrame.maxY - height - 10,
      width: width,
      height: height
    )
    let window = NSPanel(
      contentRect: rect,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    window.level = .statusBar
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    window.isOpaque = false
    window.backgroundColor = .clear
    window.hasShadow = true

    let container = NSVisualEffectView(frame: CGRect(origin: .zero, size: rect.size))
    container.material = .hudWindow
    container.state = .active
    container.wantsLayer = true
    container.layer?.cornerRadius = 16
    container.layer?.masksToBounds = true
    container.layer?.borderWidth = 1
    container.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

    label.font = NSFont.systemFont(ofSize: 12, weight: .medium)
    label.textColor = .white
    label.lineBreakMode = .byTruncatingTail
    label.frame = CGRect(x: 14, y: 7, width: width - 92, height: 18)
    container.addSubview(label)

    resumeButton.bezelStyle = .inline
    resumeButton.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
    resumeButton.target = self
    resumeButton.action = #selector(onResumeClick)
    resumeButton.frame = CGRect(x: width - 74, y: 5, width: 64, height: 22)
    resumeButton.isHidden = true
    container.addSubview(resumeButton)

    window.contentView = container
    panel = window
    return window
  }

  func showActing(_ summary: String) {
    hideWork?.cancel()
    let window = ensurePanel()
    window.ignoresMouseEvents = true
    label.stringValue = "Broods: \(summary)  (move mouse to pause)"
    label.frame.size.width = window.frame.width - 28
    resumeButton.isHidden = true
    window.orderFrontRegardless()
    let work = DispatchWorkItem { [weak self] in
      if !GUARD.isPaused() { self?.panel?.orderOut(nil) }
    }
    hideWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 4.0, execute: work)
  }

  func showPaused() {
    hideWork?.cancel()
    let window = ensurePanel()
    window.ignoresMouseEvents = false
    label.stringValue = "Broods paused by you"
    label.frame.size.width = window.frame.width - 92
    resumeButton.isHidden = false
    window.orderFrontRegardless()
  }

  func hide() {
    hideWork?.cancel()
    panel?.orderOut(nil)
  }

  @objc private func onResumeClick() {
    GUARD.resume()
  }
}

var eventTap: CFMachPort?

func startPhysicalOverrideTap() {
  guard CONFIG.overlay, AXIsProcessTrusted() else { return }
  let mask =
    (1 << CGEventType.mouseMoved.rawValue) |
    (1 << CGEventType.leftMouseDown.rawValue) |
    (1 << CGEventType.rightMouseDown.rawValue) |
    (1 << CGEventType.keyDown.rawValue)
  guard let tap = CGEvent.tapCreate(
    tap: .cgSessionEventTap,
    place: .headInsertEventTap,
    options: .listenOnly,
    eventsOfInterest: CGEventMask(mask),
    callback: { _, type, event, _ in
      if event.getIntegerValueField(.eventSourceUserData) != BROODS_EVENT_TAG {
        GUARD.handlePhysicalEvent(
          type: type,
          location: event.location,
          keyCode: event.getIntegerValueField(.keyboardEventKeycode)
        )
      }
      return Unmanaged.passUnretained(event)
    },
    userInfo: nil
  ) else { return }
  eventTap = tap
  let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
}

// --- main loop --------------------------------------------------------------

var lastIndexedElements: [IndexedElement] = []
var lastIndexedBundleId: String? = nil

func runStdinLoop() {
  let decoder = JSONDecoder()
  let encoder = JSONEncoder()
  while let line = readLine(strippingNewline: true) {
    guard let data = line.data(using: .utf8), !line.isEmpty else { continue }
    var reply: Reply
    do {
      let request = try decoder.decode(Request.self, from: data)
      let requestId = request.id ?? ""
      reply = Reply(id: requestId)
      do {
        try perform(request, into: &reply)
      } catch let failure as ActionError {
        reply.error = failure.message
      } catch {
        reply.error = error.localizedDescription
      }
      if reply.error == nil, reply.display == nil, reply.permissions == nil {
        reply.app = frontmostBundleId()
      }
    } catch {
      reply = Reply(id: "", error: "malformed request: \(error)")
    }
    if let encoded = try? encoder.encode(reply), let text = String(data: encoded, encoding: .utf8) {
      print(text)
    }
  }
  DispatchQueue.main.async { NSApp.terminate(nil) }
}

setvbuf(stdout, nil, _IOLBF, 0)
if CONFIG.overlay {
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  DispatchQueue.main.async { startPhysicalOverrideTap() }
  DispatchQueue.global(qos: .userInteractive).async { runStdinLoop() }
  app.run()
} else {
  runStdinLoop()
}

// --- actions ----------------------------------------------------------------

func frontmostBundleId() -> String? {
  return NSWorkspace.shared.frontmostApplication?.bundleIdentifier
}

func blockedWindowIdsOnScreen() -> [CGWindowID] {
  if CONFIG.blockedApps.isEmpty { return [] }
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    return []
  }
  var ids: [CGWindowID] = []
  for info in raw {
    guard let pid = info[kCGWindowOwnerPID as String] as? pid_t,
          let wid = info[kCGWindowNumber as String] as? CGWindowID,
          let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier,
          CONFIG.blockedApps.contains(bundle) else {
      continue
    }
    ids.append(wid)
  }
  return ids.sorted()
}

func checkBlockedPoint(_ screenPoint: CGPoint) throws {
  if CONFIG.blockedApps.isEmpty { return }
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    return
  }
  for info in raw {
    guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
          let pid = info[kCGWindowOwnerPID as String] as? pid_t,
          let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
          let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
          rect.contains(screenPoint) else {
      continue
    }
    if let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier,
       CONFIG.blockedApps.contains(bundle) {
      throw ActionError(
        message: "Blocked: target coordinate hits \(bundle), which is on this computer's sensitive-app blocklist. Allow it with --allow-apps."
      )
    }
    return
  }
}

func sleepInterruptible(_ seconds: Double) throws {
  let deadline = Date().addingTimeInterval(seconds)
  while Date() < deadline {
    if GUARD.isPaused() {
      throw ActionError(
        message: "Paused by user on this computer. Ask the user to resume screen control before continuing."
      )
    }
    let remaining = deadline.timeIntervalSinceNow
    if remaining <= 0 { break }
    usleep(UInt32(min(remaining, 0.1) * 1_000_000))
  }
}

func checkBlockedApp(for action: String) throws {
  let exempt: Set<String> = ["display", "permissions", "resume", "open_application", "list_windows", "wait"]
  if exempt.contains(action) { return }
  if let bundle = frontmostBundleId(), CONFIG.blockedApps.contains(bundle) {
    throw ActionError(
      message: "Blocked: \(bundle) is on this computer's sensitive-app blocklist. Switch apps or allow it with --allow-apps."
    )
  }
}

func checkPaused(for action: String) throws {
  let exempt: Set<String> = ["display", "permissions", "resume"]
  if exempt.contains(action) { return }
  if GUARD.isPaused() {
    throw ActionError(
      message: "Paused by user on this computer. Ask the user to resume screen control before continuing."
    )
  }
}

func perform(_ request: Request, into reply: inout Reply) throws {
  try checkPaused(for: request.action)
  try checkBlockedApp(for: request.action)

  let metaActions: Set<String> = ["display", "permissions", "resume"]
  if !metaActions.contains(request.action) {
    wakeDisplay()
    GUARD.markActive()
    if CONFIG.overlay && request.action != "batch" {
      let actionLabel = request.action.replacingOccurrences(of: "_", with: " ")
      DispatchQueue.main.async { OverlayPill.shared.showActing(actionLabel) }
    }
  }

  switch request.action {
  case "display":
    reply.display = displayInfo()
  case "permissions":
    reply.permissions = permissions(request: request.request ?? false)
  case "resume":
    GUARD.resume()
    reply.text = "Resumed"
  case "batch":
    guard let steps = request.actions, !steps.isEmpty else {
      throw ActionError(message: "batch needs a non-empty actions array")
    }
    var lastText: String? = nil
    var lastImage: EncodedImage? = nil
    for step in steps {
      if step.action == "batch" {
        throw ActionError(message: "nested batch is not supported")
      }
      var stepReply = Reply(id: request.id ?? "")
      try perform(step, into: &stepReply)
      if let text = stepReply.text { lastText = text }
      if let image = stepReply.image { lastImage = image }
    }
    reply.image = lastImage
    reply.text = lastImage == nil ? (lastText ?? "OK (\(steps.count) steps)") : nil
  case "screenshot":
    reply.image = try screenshot(region: nil)
  case "zoom":
    guard let region = request.region, region.count == 4 else {
      throw ActionError(message: "zoom needs region [x0, y0, x1, y1]")
    }
    reply.image = try screenshot(region: region)
  case "list_windows":
    reply.text = listWindows()
  case "inspect_ui":
    reply.text = try inspectUI()
  case "click_element":
    guard let target = request.element, !target.isEmpty else {
      throw ActionError(message: "click_element needs element (ref like e1 or label from inspect_ui)")
    }
    reply.text = try clickElement(target)
  case "wait_for_change":
    reply.image = try waitForChange(duration: min(max(request.duration ?? 5, 0.2), 30))
  case "cursor_position":
    let pixel = toShot(cursor())
    reply.text = "X=\(Int(pixel.x.rounded())),Y=\(Int(pixel.y.rounded()))"
  case "mouse_move":
    post(mouse: .mouseMoved, at: try point(request.coordinate, "coordinate"), button: .left)
    usleep(CLICK_DELAY_US)
    reply.text = "OK"
  case "left_click", "right_click", "middle_click", "double_click", "triple_click":
    try click(request)
    reply.text = "OK"
  case "left_mouse_down":
    let at = request.coordinate != nil ? try point(request.coordinate, "coordinate") : cursor()
    try checkBlockedPoint(at)
    post(mouse: .leftMouseDown, at: at, button: .left)
    reply.text = "OK"
  case "left_mouse_up":
    let at = request.coordinate != nil ? try point(request.coordinate, "coordinate") : cursor()
    try checkBlockedPoint(at)
    post(mouse: .leftMouseUp, at: at, button: .left)
    reply.text = "OK"
  case "left_click_drag":
    let from = try point(request.startCoordinate, "start_coordinate")
    let to = try point(request.coordinate, "coordinate")
    try checkBlockedPoint(from)
    try checkBlockedPoint(to)
    try withModifiers(request.text) {
      post(mouse: .mouseMoved, at: from, button: .left)
      post(mouse: .leftMouseDown, at: from, button: .left)
      usleep(CLICK_DELAY_US)
      post(mouse: .leftMouseDragged, at: to, button: .left)
      usleep(CLICK_DELAY_US)
      post(mouse: .leftMouseUp, at: to, button: .left)
    }
    reply.text = "OK"
  case "scroll":
    try scroll(request)
    reply.text = "OK"
  case "open_application":
    guard let name = request.text, !name.isEmpty else {
      throw ActionError(message: "open_application needs text: an app name or bundle id")
    }
    reply.text = try openApplication(name)
  case "key":
    guard let chord = request.text, !chord.isEmpty else {
      throw ActionError(message: "key needs text, e.g. \"Return\" or \"cmd+s\"")
    }
    for _ in 0..<max(1, min(request.repeatCount ?? 1, 100)) {
      try checkPaused(for: "key")
      try pressChord(chord)
    }
    reply.text = "OK"
  case "hold_key":
    guard let chord = request.text, !chord.isEmpty else {
      throw ActionError(message: "hold_key needs text")
    }
    let seconds = min(max(request.duration ?? 1, 0), 300)
    let (code, flags) = try parseChord(chord)
    keyEvent(code, flags: flags, down: true)
    defer { keyEvent(code, flags: flags, down: false) }
    try sleepInterruptible(seconds)
    reply.text = "OK"
  case "type":
    guard let text = request.text else { throw ActionError(message: "type needs text") }
    try typeText(text)
    reply.text = "OK"
  case "wait":
    let seconds = min(max(request.duration ?? 1, 0), 300)
    try sleepInterruptible(seconds)
    reply.text = "OK"
  default:
    throw ActionError(message: "unknown action \(request.action)")
  }
}

// --- accessibility & windows ------------------------------------------------

func listWindows() -> String {
  let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
    return "No visible windows"
  }
  var lines: [String] = []
  for info in raw {
    guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
          let owner = info[kCGWindowOwnerName as String] as? String,
          let pid = info[kCGWindowOwnerPID as String] as? pid_t,
          let boundsDict = info[kCGWindowBounds as String] as? [String: Any],
          let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
          rect.width >= 40, rect.height >= 40 else {
      continue
    }
    let title = (info[kCGWindowName as String] as? String) ?? ""
    let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""
    let topLeft = toShot(CGPoint(x: rect.minX, y: rect.minY))
    let bottomRight = toShot(CGPoint(x: rect.maxX, y: rect.maxY))
    let front = pid == frontPid ? " [frontmost]" : ""
    let titlePart = title.isEmpty ? "" : " \"\(title.prefix(60))\""
    let bundlePart = bundle.isEmpty ? "" : " (\(bundle))"
    lines.append(
      "- \(owner)\(bundlePart)\(titlePart)\(front) [\(Int(topLeft.x)),\(Int(topLeft.y)),\(Int(bottomRight.x - topLeft.x))x\(Int(bottomRight.y - topLeft.y))]"
    )
    if lines.count >= 25 { break }
  }
  return lines.isEmpty ? "No visible windows" : lines.joined(separator: "\n")
}

func axString(_ element: AXUIElement, _ attribute: String) -> String? {
  var value: AnyObject?
  guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
  if let text = value as? String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
  return nil
}

func axFrame(_ element: AXUIElement) -> CGRect? {
  var posVal: AnyObject?
  var sizeVal: AnyObject?
  guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posVal) == .success,
        AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeVal) == .success,
        let posAX = posVal, let sizeAX = sizeVal else {
    return nil
  }
  var point = CGPoint.zero
  var size = CGSize.zero
  guard AXValueGetValue(posAX as! AXValue, .cgPoint, &point),
        AXValueGetValue(sizeAX as! AXValue, .cgSize, &size),
        size.width > 1, size.height > 1 else {
    return nil
  }
  return CGRect(origin: point, size: size)
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
  var value: AnyObject?
  guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
        let list = value as? [AXUIElement] else {
    return []
  }
  return list
}

func inspectUI() throws -> String {
  guard AXIsProcessTrusted() else {
    throw ActionError(message: "Accessibility permission is required for inspect_ui")
  }
  guard let app = NSWorkspace.shared.frontmostApplication else {
    throw ActionError(message: "no frontmost application")
  }
  let appElement = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetMessagingTimeout(appElement, 1.0)
  var focusedWindow: AnyObject?
  let root: AXUIElement
  if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow) == .success,
     let window = focusedWindow {
    root = window as! AXUIElement
  } else {
    root = appElement
  }
  let bounds = displayBounds()
  let deadline = Date().addingTimeInterval(4.0)
  var found: [IndexedElement] = []
  var lines: [String] = []

  func walk(_ node: AXUIElement, depth: Int) {
    if depth > MAX_AX_DEPTH || found.count >= MAX_AX_ELEMENTS || Date() >= deadline { return }
    let role = axString(node, kAXRoleAttribute) ?? ""
    let label = axString(node, kAXTitleAttribute)
      ?? axString(node, kAXDescriptionAttribute)
      ?? axString(node, kAXPlaceholderValueAttribute)
      ?? axString(node, kAXValueAttribute)
    if INTERACTIVE_ROLES.contains(role), let frame = axFrame(node), bounds.intersects(frame) {
      let shortRole = role.hasPrefix("AX") ? String(role.dropFirst(2)).lowercased() : role.lowercased()
      let trimmedLabel = label.map { String($0.prefix(60)).replacingOccurrences(of: "\n", with: " ") } ?? ""
      if !trimmedLabel.isEmpty || role != "AXStaticText" {
        let ref = "e\(found.count + 1)"
        let center = CGPoint(x: frame.midX, y: frame.midY)
        let shotCenter = toShot(center)
        found.append(IndexedElement(ref: ref, element: node, role: shortRole, label: trimmedLabel, center: center))
        let quoted = trimmedLabel.isEmpty ? "" : " \"\(trimmedLabel)\""
        lines.append("\(ref) [\(shortRole)]\(quoted) @(\(Int(shotCenter.x.rounded())),\(Int(shotCenter.y.rounded())))")
      }
    }
    for child in axChildren(node) {
      walk(child, depth: depth + 1)
      if found.count >= MAX_AX_ELEMENTS || Date() >= deadline { return }
    }
  }

  walk(root, depth: 0)
  lastIndexedElements = found
  lastIndexedBundleId = app.bundleIdentifier
  let header = "\(app.localizedName ?? "App") (\(app.bundleIdentifier ?? "")) — \(found.count) elements"
  return ([header] + lines).joined(separator: "\n")
}

func clickElement(_ target: String) throws -> String {
  if lastIndexedElements.isEmpty || lastIndexedBundleId != frontmostBundleId() {
    lastIndexedElements = []
    _ = try inspectUI()
  }
  let lowered = target.lowercased()
  guard let match = lastIndexedElements.first(where: { $0.ref.lowercased() == lowered })
    ?? lastIndexedElements.first(where: { !$0.label.isEmpty && $0.label.lowercased() == lowered })
    ?? lastIndexedElements.first(where: { !$0.label.isEmpty && $0.label.lowercased().contains(lowered) }) else {
    throw ActionError(message: "no UI element matching \"\(target)\"; run inspect_ui first")
  }
  try checkBlockedPoint(match.center)
  if AXUIElementPerformAction(match.element, kAXPressAction as CFString) == .success {
    return "Pressed \(match.ref) [\(match.role)] \(match.label)"
  }
  post(mouse: .mouseMoved, at: match.center, button: .left)
  usleep(CLICK_DELAY_US)
  post(mouse: .leftMouseDown, at: match.center, button: .left, clickState: 1)
  post(mouse: .leftMouseUp, at: match.center, button: .left, clickState: 1)
  return "Clicked \(match.ref) [\(match.role)] \(match.label)"
}

// --- mouse & keyboard -------------------------------------------------------

func click(_ request: Request) throws {
  let at = request.coordinate != nil ? try point(request.coordinate, "coordinate") : cursor()
  try checkBlockedPoint(at)
  let (down, up, button): (CGEventType, CGEventType, CGMouseButton)
  switch request.action {
  case "right_click": (down, up, button) = (.rightMouseDown, .rightMouseUp, .right)
  case "middle_click": (down, up, button) = (.otherMouseDown, .otherMouseUp, .center)
  default: (down, up, button) = (.leftMouseDown, .leftMouseUp, .left)
  }
  let count = request.action == "double_click" ? 2 : request.action == "triple_click" ? 3 : 1
  try withModifiers(request.text) {
    post(mouse: .mouseMoved, at: at, button: button)
    usleep(CLICK_DELAY_US)
    for state in 1...count {
      post(mouse: down, at: at, button: button, clickState: state)
      post(mouse: up, at: at, button: button, clickState: state)
      if state < count { usleep(CLICK_DELAY_US) }
    }
  }
}

func scroll(_ request: Request) throws {
  let amount = Int32(max(1, min(request.scrollAmount ?? 3, 100)))
  var dy: Int32 = 0
  var dx: Int32 = 0
  switch request.scrollDirection ?? "down" {
  case "up": dy = amount
  case "down": dy = -amount
  case "left": dx = amount
  case "right": dx = -amount
  default: throw ActionError(message: "scroll_direction must be up, down, left or right")
  }
  let targetPoint = request.coordinate != nil ? try point(request.coordinate, "coordinate") : cursor()
  try checkBlockedPoint(targetPoint)
  if request.coordinate != nil {
    post(mouse: .mouseMoved, at: targetPoint, button: .left)
    usleep(CLICK_DELAY_US)
  }
  try withModifiers(request.text) {
    if let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
      event.setIntegerValueField(.eventSourceUserData, value: BROODS_EVENT_TAG)
      event.post(tap: .cghidEventTap)
    }
  }
}

var wakeAssertion: IOPMAssertionID = 0

func wakeDisplay() {
  guard CGDisplayIsAsleep(CGMainDisplayID()) != 0 else { return }
  IOPMAssertionDeclareUserActivity("Broods computer use" as CFString, kIOPMUserActiveLocal, &wakeAssertion)
  for _ in 0..<30 where CGDisplayIsAsleep(CGMainDisplayID()) != 0 {
    usleep(100_000)
  }
}

// --- applications -----------------------------------------------------------

func openApplication(_ name: String) throws -> String {
  guard let url = applicationURL(name) else {
    let running = NSWorkspace.shared.runningApplications
      .filter { $0.activationPolicy == .regular }
      .compactMap { $0.localizedName }
    throw ActionError(message: "no app named \(name). Running apps: \(running.joined(separator: ", "))")
  }
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = true
  let done = DispatchSemaphore(value: 0)
  var opened: NSRunningApplication?
  var failure: Error?
  NSWorkspace.shared.openApplication(at: url, configuration: configuration) { app, error in
    opened = app
    failure = error
    done.signal()
  }
  if done.wait(timeout: .now() + OPEN_APP_TIMEOUT_S) == .timedOut {
    throw ActionError(message: "\(name) did not open within \(Int(OPEN_APP_TIMEOUT_S))s")
  }
  guard let app = opened else {
    throw ActionError(message: failure?.localizedDescription ?? "\(name) did not open")
  }
  app.activate()
  for _ in 0..<20 where NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
    usleep(CLICK_DELAY_US)
  }
  let reply = "Opened \(app.localizedName ?? name)"
  if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { return reply }

  return "\(reply), but another app is still in front"
}

func applicationURL(_ name: String) -> URL? {
  if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) { return url }
  let lowered = name.lowercased()
  let wanted = lowered.hasSuffix(".app") ? String(lowered.dropLast(4)) : lowered
  if let app = NSWorkspace.shared.runningApplications.first(where: {
    $0.localizedName?.lowercased() == wanted
  }), let url = app.bundleURL {
    return url
  }
  let folders = ["/Applications", "/System/Applications", "/System/Applications/Utilities",
                 NSHomeDirectory() + "/Applications"]
  for folder in folders {
    let entries = (try? FileManager.default.contentsOfDirectory(atPath: folder)) ?? []
    if let entry = entries.first(where: { $0.lowercased() == wanted + ".app" }) {
      return URL(fileURLWithPath: folder).appendingPathComponent(entry)
    }
  }

  return nil
}

// --- keyboard ---------------------------------------------------------------

func parseChord(_ chord: String) throws -> (CGKeyCode, CGEventFlags) {
  let parts = chord.split(separator: "+").map { String($0) }
  guard let last = parts.last else { throw ActionError(message: "empty key chord") }
  var flags: CGEventFlags = []
  for modifier in parts.dropLast() {
    guard let flag = MODIFIER_FLAGS[modifier.lowercased()] else {
      throw ActionError(message: "unknown modifier \(modifier)")
    }
    flags.insert(flag)
  }
  guard let code = KEY_CODES[last.lowercased()] else {
    throw ActionError(message: "unknown key \(last); use xdotool names like Return, Tab, ctrl+s")
  }
  if last.count == 1, last.uppercased() == last, last.lowercased() != last {
    flags.insert(.maskShift)
  }

  return (code, flags)
}

func pressChord(_ chord: String) throws {
  let (code, flags) = try parseChord(chord)
  keyEvent(code, flags: flags, down: true)
  keyEvent(code, flags: flags, down: false)
}

func keyEvent(_ code: CGKeyCode, flags: CGEventFlags, down: Bool) {
  guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { return }
  event.flags = flags
  event.setIntegerValueField(.eventSourceUserData, value: BROODS_EVENT_TAG)
  event.post(tap: .cghidEventTap)
  usleep(TYPING_DELAY_US)
}

func typeText(_ text: String) throws {
  for unit in text.utf16 {
    if GUARD.isPaused() {
      throw ActionError(
        message: "Paused by user on this computer. Ask the user to resume screen control before continuing."
      )
    }
    var units = [unit]
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
      down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &units)
      up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &units)
      down.flags = []
      up.flags = []
      down.setIntegerValueField(.eventSourceUserData, value: BROODS_EVENT_TAG)
      up.setIntegerValueField(.eventSourceUserData, value: BROODS_EVENT_TAG)
      down.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    }
    usleep(TYPING_DELAY_US)
  }
}

func withModifiers(_ chord: String?, _ body: () throws -> Void) throws {
  guard let chord, !chord.isEmpty else {
    try body()
    return
  }
  var codes: [CGKeyCode] = []
  for name in chord.split(separator: "+") {
    guard let code = KEY_CODES[String(name).lowercased()], MODIFIER_FLAGS[String(name).lowercased()] != nil else {
      throw ActionError(message: "unknown modifier \(name)")
    }
    codes.append(code)
  }
  for code in codes { keyEvent(code, flags: [], down: true) }
  defer { for code in codes.reversed() { keyEvent(code, flags: [], down: false) } }
  try body()
}

// --- mouse ------------------------------------------------------------------

func cursor() -> CGPoint {
  return CGEvent(source: nil)?.location ?? .zero
}

func post(mouse type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int = 1) {
  guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
  event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
  event.setIntegerValueField(.eventSourceUserData, value: BROODS_EVENT_TAG)
  event.post(tap: .cghidEventTap)
}

func point(_ pair: [Double]?, _ field: String) throws -> CGPoint {
  guard let pair, pair.count == 2 else {
    throw ActionError(message: "\(field) must be [x, y] in screenshot pixels")
  }
  let shot = shotSize()
  guard pair[0] >= 0, pair[1] >= 0, pair[0] <= shot.width, pair[1] <= shot.height else {
    throw ActionError(message: "\(field) [\(Int(pair[0])), \(Int(pair[1]))] is outside the \(Int(shot.width))x\(Int(shot.height)) screenshot")
  }

  return fromShot(CGPoint(x: pair[0], y: pair[1]))
}

// --- display and scaling ----------------------------------------------------

func displayBounds() -> CGRect {
  return CGDisplayBounds(CGMainDisplayID())
}

func shotSize() -> CGSize {
  let bounds = displayBounds()
  let factor = min(1, MAX_SHOT_EDGE / max(bounds.width, bounds.height))

  return CGSize(width: (bounds.width * factor).rounded(), height: (bounds.height * factor).rounded())
}

func fromShot(_ pixel: CGPoint) -> CGPoint {
  let bounds = displayBounds()
  let shot = shotSize()

  return CGPoint(x: bounds.minX + pixel.x * bounds.width / shot.width, y: bounds.minY + pixel.y * bounds.height / shot.height)
}

func toShot(_ point: CGPoint) -> CGPoint {
  let bounds = displayBounds()
  let shot = shotSize()

  return CGPoint(x: (point.x - bounds.minX) * shot.width / bounds.width, y: (point.y - bounds.minY) * shot.height / bounds.height)
}

func displayInfo() -> Display {
  let shot = shotSize()
  let bounds = displayBounds()

  return Display(width: Int(shot.width), height: Int(shot.height), scale: Double(bounds.width / shot.width))
}

func permissions(request: Bool) -> Permissions {
  if request {
    _ = CGRequestScreenCaptureAccess()
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
  }

  return Permissions(screenRecording: CGPreflightScreenCaptureAccess(), accessibility: AXIsProcessTrusted())
}

// --- capture (ScreenCaptureKit in-memory first, screencapture fallback) -----

@available(macOS 14.0, *)
final class ScreenCaptureCache {
  static let shared = ScreenCaptureCache()
  private var cachedDisplayId: CGDirectDisplayID = 0
  private var cachedExcluded: [CGWindowID] = []
  private var cachedFilter: SCContentFilter?
  private var cachedWidth: Int = 0
  private var cachedHeight: Int = 0
  private var cachedConfig: SCStreamConfiguration?

  func capture(displayId: CGDirectDisplayID, width: Int, height: Int, excluded: [CGWindowID]) -> CGImage? {
    let done = DispatchSemaphore(value: 0)
    var captured: CGImage?
    Task.detached(priority: .userInitiated) {
      defer { done.signal() }
      do {
        let (filter, config) = try await self.filterAndConfig(
          displayId: displayId,
          width: width,
          height: height,
          excluded: excluded,
          refresh: false
        )
        captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
      } catch {
        do {
          let (filter, config) = try await self.filterAndConfig(
            displayId: displayId,
            width: width,
            height: height,
            excluded: excluded,
            refresh: true
          )
          captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        } catch {
          captured = nil
        }
      }
    }
    _ = done.wait(timeout: .now() + 5.0)
    return captured
  }

  private func filterAndConfig(
    displayId: CGDirectDisplayID,
    width: Int,
    height: Int,
    excluded: [CGWindowID],
    refresh: Bool
  ) async throws -> (SCContentFilter, SCStreamConfiguration) {
    if !refresh,
       cachedDisplayId == displayId,
       cachedWidth == width,
       cachedHeight == height,
       cachedExcluded == excluded,
       let filter = cachedFilter,
       let config = cachedConfig {
      return (filter, config)
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first else {
      throw ActionError(message: "no active display found")
    }
    let excludedSet = Set(excluded)
    let excludedWindows = excludedSet.isEmpty
      ? []
      : content.windows.filter { excludedSet.contains($0.windowID) }
    let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
    let config = SCStreamConfiguration()
    config.width = width
    config.height = height
    config.showsCursor = true
    cachedDisplayId = displayId
    cachedExcluded = excluded
    cachedWidth = width
    cachedHeight = height
    cachedFilter = filter
    cachedConfig = config
    return (filter, config)
  }
}

@available(macOS 14.0, *)
func captureWithScreenCaptureKit(excluded: [CGWindowID]) -> CGImage? {
  let shot = shotSize()
  return ScreenCaptureCache.shared.capture(
    displayId: CGMainDisplayID(),
    width: Int(shot.width),
    height: Int(shot.height),
    excluded: excluded
  )
}

func captureWithCli() throws -> CGImage {
  if !blockedWindowIdsOnScreen().isEmpty {
    throw ActionError(
      message: "screen capture refused: a blocked sensitive-app window is visible and ScreenCaptureKit exclusion is unavailable"
    )
  }
  let path = NSTemporaryDirectory() + "broods-desktop-\(UUID().uuidString).png"
  defer { try? FileManager.default.removeItem(atPath: path) }
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  process.arguments = ["-x", "-m", "-t", "png", path]
  try process.run()
  process.waitUntilExit()
  guard process.terminationStatus == 0,
        let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
        let source = CGImageSourceCreateWithData(data as CFData, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary) else {
    throw ActionError(message: "screen capture failed; grant Screen Recording to this terminal (broods machine --doctor)")
  }

  return image
}

func captureDisplay() throws -> CGImage {
  let excluded = blockedWindowIdsOnScreen()
  if #available(macOS 14.0, *), let image = captureWithScreenCaptureKit(excluded: excluded) {
    return image
  }

  return try captureWithCli()
}

func lumaSample(_ image: CGImage) -> [UInt8] {
  let side = 32
  var bytes = [UInt8](repeating: 0, count: side * side)
  guard let ctx = CGContext(
    data: &bytes,
    width: side,
    height: side,
    bitsPerComponent: 8,
    bytesPerRow: side,
    space: CGColorSpaceCreateDeviceGray(),
    bitmapInfo: CGImageAlphaInfo.none.rawValue
  ) else { return bytes }
  ctx.interpolationQuality = .low
  ctx.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
  return bytes
}

func sampleDiff(_ a: [UInt8], _ b: [UInt8]) -> Double {
  guard a.count == b.count, !a.isEmpty else { return 1.0 }
  var sum = 0.0
  for i in 0..<a.count {
    sum += abs(Double(a[i]) - Double(b[i]))
  }
  return sum / (Double(a.count) * 255.0)
}

func waitForChange(duration: Double) throws -> EncodedImage {
  let baseline = lumaSample(try captureDisplay())
  let deadline = Date().addingTimeInterval(duration)
  var latest: CGImage?
  while Date() < deadline {
    if GUARD.isPaused() {
      throw ActionError(message: "Paused by user on this computer. Ask the user to resume screen control before continuing.")
    }
    usleep(WAIT_POLL_US)
    let current = try captureDisplay()
    latest = current
    if sampleDiff(baseline, lumaSample(current)) >= CHANGE_THRESHOLD {
      break
    }
  }
  let image = try latest ?? captureDisplay()
  let shot = shotSize()
  let finalImage = (image.width == Int(shot.width) && image.height == Int(shot.height)) ? image : try resize(image, to: shot)

  return try encode(finalImage)
}

func screenshot(region: [Double]?) throws -> EncodedImage {
  let full = try captureDisplay()
  let shot = shotSize()
  if region == nil && full.width == Int(shot.width) && full.height == Int(shot.height) {
    return try encode(full)
  }
  var source = full
  var frame = shot
  if let region {
    let sx = CGFloat(full.width) / shot.width
    let sy = CGFloat(full.height) / shot.height
    let rect = CGRect(x: region[0] * sx, y: region[1] * sy, width: (region[2] - region[0]) * sx, height: (region[3] - region[1]) * sy).integral
    guard rect.width > 0, rect.height > 0, let cropped = full.cropping(to: rect) else {
      throw ActionError(message: "zoom region must be [x0, y0, x1, y1] inside the screenshot with x1 > x0 and y1 > y0")
    }
    source = cropped
    frame = fit(rect.size, into: shot)
  }

  return try encode(try resize(source, to: frame))
}

func fit(_ size: CGSize, into box: CGSize) -> CGSize {
  let factor = min(box.width / size.width, box.height / size.height)

  return CGSize(width: max(1, (size.width * factor).rounded()), height: max(1, (size.height * factor).rounded()))
}

func resize(_ image: CGImage, to size: CGSize) throws -> CGImage {
  guard let context = CGContext(data: nil, width: Int(size.width), height: Int(size.height), bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
    throw ActionError(message: "could not allocate the screenshot bitmap")
  }
  context.interpolationQuality = .high
  context.draw(image, in: CGRect(origin: .zero, size: size))
  guard let result = context.makeImage() else { throw ActionError(message: "could not scale the screenshot") }

  return result
}

func encode(_ image: CGImage) throws -> EncodedImage {
  // Small zoom crops stay lossless PNG; full-screen frames encode straight to JPEG to avoid double-encoding.
  if image.width * image.height <= 400_000 {
    let png = try encode(image, as: UTType.png, quality: nil)
    if png.count <= MAX_PNG_BYTES {
      return EncodedImage(data: png.base64EncodedString(), mediaType: "image/png")
    }
  }
  let jpeg = try encode(image, as: UTType.jpeg, quality: JPEG_QUALITY)

  return EncodedImage(data: jpeg.base64EncodedString(), mediaType: "image/jpeg")
}

func encode(_ image: CGImage, as type: UTType, quality: Double?) throws -> Data {
  let data = NSMutableData()
  guard let destination = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else {
    throw ActionError(message: "could not create the image encoder")
  }
  var options: [CFString: Any] = [:]
  if let quality { options[kCGImageDestinationLossyCompressionQuality] = quality }
  CGImageDestinationAddImage(destination, image, options as CFDictionary)
  guard CGImageDestinationFinalize(destination) else { throw ActionError(message: "could not encode the screenshot") }

  return data as Data
}
