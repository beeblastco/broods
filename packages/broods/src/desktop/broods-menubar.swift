// The one background item of `broods machine setup`. Arguments:
// `<status.json> <paused file> <service.json> <launchd target> <menu|headless> <log> <service command...>`.
import AppKit
import Foundation

let arguments = CommandLine.arguments
guard arguments.count >= 8 else { exit(64) }
let statusURL = URL(fileURLWithPath: arguments[1])
let pausedPath = arguments[2]
let configURL = URL(fileURLWithPath: arguments[3])
let serviceTarget = arguments[4]
let showsMenu = arguments[5] == "menu"
let logPath = arguments[6]
let serviceCommand = Array(arguments[7...])
let restartDelay = 10.0
let MENU_WIDTH: CGFloat = 270

struct ScreenGrants: Decodable {
  let screenRecording: Bool
  let accessibility: Bool
}

struct Status: Decodable {
  let state: String
  let sandbox: String
  let detail: String?
  let since: String?
  let screen: ScreenGrants?
}

final class HeaderView: NSView {
  private let dot = NSView()
  private let titleField = NSTextField(labelWithString: "")
  private let stateField = NSTextField(labelWithString: "")
  private let noteField = NSTextField(wrappingLabelWithString: "")

  init() {
    super.init(frame: CGRect(x: 0, y: 0, width: MENU_WIDTH, height: 34))
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    addSubview(dot)

    titleField.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
    titleField.lineBreakMode = .byTruncatingTail
    addSubview(titleField)

    stateField.font = NSFont.systemFont(ofSize: 12, weight: .regular)
    stateField.textColor = .secondaryLabelColor
    stateField.alignment = .right
    addSubview(stateField)

    noteField.font = NSFont.systemFont(ofSize: 11, weight: .regular)
    noteField.textColor = .secondaryLabelColor
    noteField.maximumNumberOfLines = 3
    noteField.preferredMaxLayoutWidth = MENU_WIDTH - 28
    addSubview(noteField)
  }

  required init?(coder: NSCoder) { fatalError() }

  func update(sandbox: String, state: String, color: NSColor, note: String?) {
    dot.layer?.backgroundColor = color.cgColor
    titleField.stringValue = sandbox
    stateField.stringValue = state.capitalized
    let trimmed = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    noteField.stringValue = trimmed
    noteField.isHidden = trimmed.isEmpty

    let topHeight: CGFloat = 28
    var totalHeight = topHeight + 4
    var noteHeight: CGFloat = 0
    if !trimmed.isEmpty {
      noteHeight = ceil(noteField.sizeThatFits(CGSize(width: MENU_WIDTH - 28, height: 60)).height)
      totalHeight += noteHeight + 6
    }
    frame = CGRect(x: 0, y: 0, width: MENU_WIDTH, height: totalHeight)
    let topY = totalHeight - topHeight
    dot.frame = CGRect(x: 14, y: topY + 10, width: 8, height: 8)
    stateField.frame = CGRect(x: MENU_WIDTH - 96, y: topY + 5, width: 82, height: 18)
    titleField.frame = CGRect(x: 28, y: topY + 5, width: MENU_WIDTH - 128, height: 18)
    if !trimmed.isEmpty {
      noteField.frame = CGRect(x: 14, y: 6, width: MENU_WIDTH - 28, height: noteHeight)
    }
  }
}

final class Broods: NSObject, NSApplicationDelegate, NSMenuDelegate {
  var item: NSStatusItem?
  let headerItem = NSMenuItem()
  let headerView = HeaderView()
  let pause = NSMenuItem(title: "", action: #selector(togglePause), keyEquivalent: "")
  let screen = NSMenuItem(title: "Screen control", action: #selector(toggleScreen), keyEquivalent: "")
  let privacy = NSMenuItem(title: "Open Privacy Settings…", action: #selector(openPrivacy), keyEquivalent: "")
  var privacyURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
  var service: Process?
  var restarting = false
  var stopping = false
  var awaitingEnableCheck = false
  var enableCheckSince: String?
  var shown = ""
  var signals: [DispatchSourceSignal] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    for number in [SIGTERM, SIGINT] {
      signal(number, SIG_IGN)
      let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
      source.setEventHandler { self.quit() }
      source.resume()
      signals.append(source)
    }
    startService()
    guard showsMenu else { return }
    let menu = NSMenu()
    menu.delegate = self
    menu.minimumWidth = MENU_WIDTH
    headerItem.view = headerView
    menu.addItem(headerItem)
    menu.addItem(.separator())

    pause.target = self
    menu.addItem(pause)

    screen.target = self
    screen.image = symbol("display")
    screen.state = readConfig()?["computer"] as? Bool == true ? .on : .off
    menu.addItem(screen)

    privacy.target = self
    privacy.image = symbol("lock.shield")
    privacy.isHidden = true
    menu.addItem(privacy)

    menu.addItem(.separator())
    let stop = NSMenuItem(title: "Quit Broods", action: #selector(stopAll), keyEquivalent: "q")
    stop.target = self
    stop.image = symbol("power")
    menu.addItem(stop)

    item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    item?.menu = menu
    refresh()
    Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in self.refresh() }
  }

  func symbol(_ name: String) -> NSImage? {
    let image = NSImage(systemSymbolName: name, accessibilityDescription: nil)
    image?.isTemplate = true
    return image
  }

  func startService() {
    if stopping { return }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: serviceCommand[0])
    process.arguments = Array(serviceCommand.dropFirst())
    if !FileManager.default.fileExists(atPath: logPath) {
      FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    if let log = FileHandle(forWritingAtPath: logPath) {
      log.seekToEndOfFile()
      process.standardOutput = log
      process.standardError = log
    }
    process.terminationHandler = { ended in
      DispatchQueue.main.async {
        if self.restarting {
          self.restarting = false
          self.startService()
        } else if ended.terminationStatus != 0 || ended.terminationReason == .uncaughtSignal {
          DispatchQueue.main.asyncAfter(deadline: .now() + restartDelay) { self.startService() }
        }
      }
    }
    do {
      try process.run()
      service = process
    } catch {
      DispatchQueue.main.asyncAfter(deadline: .now() + restartDelay) { self.startService() }
    }
  }

  func readConfig() -> [String: Any]? {
    (try? Data(contentsOf: configURL)).flatMap {
      try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
    }
  }

  func menuWillOpen(_ menu: NSMenu) {
    refresh()
  }

  func readStatus() -> Status? {
    (try? Data(contentsOf: statusURL)).flatMap {
      try? JSONDecoder().decode(Status.self, from: $0)
    }
  }

  func missingNames(for grants: ScreenGrants) -> [String] {
    var missing: [String] = []
    if !grants.screenRecording { missing.append("Screen Recording") }
    if !grants.accessibility { missing.append("Accessibility") }
    return missing
  }

  func shortNote(for status: Status?) -> String? {
    if let grants = status?.screen {
      if !grants.screenRecording && !grants.accessibility {
        privacyURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        return "Needs Screen Recording & Accessibility in Privacy Settings. Turns on automatically once granted."
      }
      if !grants.screenRecording {
        privacyURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        return "Needs Screen Recording in Privacy Settings. Turns on automatically once granted."
      }
      if !grants.accessibility {
        privacyURL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        return "Needs Accessibility in Privacy Settings. Turns on automatically once granted."
      }
    }
    return status?.detail
  }

  func showPermissionAlert(for grants: ScreenGrants) {
    let missing = missingNames(for: grants)
    if missing.isEmpty { return }
    let alert = NSAlert()
    alert.alertStyle = .informational
    alert.messageText = "Broods needs permission to control the screen"
    alert.informativeText =
      "Allow Broods under \(missing.joined(separator: " and ")) in System Settings > Privacy & Security. Screen control turns on automatically once granted."
    alert.addButton(withTitle: "Open Privacy Settings")
    alert.addButton(withTitle: "Later")
    NSApp.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn {
      openPrivacy()
    }
  }

  func refresh() {
    let status = readStatus()
    let state = service?.isRunning == true ? (status?.state ?? "starting") : "stopped"
    let sandbox = status?.sandbox ?? "Broods"
    let note = shortNote(for: status)
    let missingGrant = status?.screen.map { !$0.screenRecording || !$0.accessibility } ?? false
    let screenOn = readConfig()?["computer"] as? Bool == true
    let key = "\(sandbox)|\(state)|\(note ?? "")|\(missingGrant)|\(screenOn)"
    if key != shown {
      shown = key
      let color: NSColor = state == "connected"
        ? (missingGrant ? .systemOrange : .systemGreen)
        : state == "paused" ? .systemYellow : .systemGray
      headerView.update(sandbox: sandbox, state: state, color: color, note: note)
      screen.title = screenOn && missingGrant ? "Screen control (needs permission)" : "Screen control"
      screen.state = !screenOn ? .off : missingGrant ? .mixed : .on
      privacy.isHidden = !missingGrant

      if state == "stopped" {
        pause.title = "Start"
        pause.image = symbol("play.circle")
      } else if state == "paused" {
        pause.title = "Resume"
        pause.image = symbol("play.circle")
      } else {
        pause.title = "Pause"
        pause.image = symbol("pause.circle")
      }

      let icon = state == "connected" && !missingGrant
        ? "desktopcomputer"
        : "desktopcomputer.trianglebadge.exclamationmark"
      item?.button?.image = NSImage(systemSymbolName: icon, accessibilityDescription: "\(sandbox): \(state)")
      item?.button?.toolTip = missingGrant && note != nil ? "\(sandbox): \(note!)" : "\(sandbox) (\(state))"
    }

    if awaitingEnableCheck,
       status?.state != "stopped",
       let grants = status?.screen,
       status?.since != enableCheckSince {
      awaitingEnableCheck = false
      if missingGrant {
        DispatchQueue.main.async { self.showPermissionAlert(for: grants) }
      }
    }
  }

  func quit() {
    stopping = true
    service?.terminate()
    service?.waitUntilExit()
    exit(0)
  }

  @objc func togglePause() {
    if service?.isRunning != true {
      startService()
    } else if FileManager.default.fileExists(atPath: pausedPath) {
      try? FileManager.default.removeItem(atPath: pausedPath)
    } else {
      FileManager.default.createFile(atPath: pausedPath, contents: nil)
    }
    refresh()
  }

  @objc func toggleScreen() {
    guard var config = readConfig() else { return }
    let on = config["computer"] as? Bool != true
    config["computer"] = on
    guard let data = try? JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys]),
          (try? data.write(to: configURL, options: .atomic)) != nil
    else { return }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configURL.path)
    screen.state = on ? .on : .off
    if on {
      let asked = configURL.deletingLastPathComponent().appendingPathComponent("screen-asked")
      try? FileManager.default.removeItem(at: asked)
      enableCheckSince = readStatus()?.since
      awaitingEnableCheck = service?.isRunning == true
    } else {
      awaitingEnableCheck = false
    }
    if service?.isRunning == true {
      restarting = true
      service?.terminate()
    }
  }

  @objc func openPrivacy() {
    if let url = URL(string: privacyURL) {
      NSWorkspace.shared.open(url)
    }
  }

  @objc func stopAll() {
    let launchctl = Process()
    launchctl.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    launchctl.arguments = ["bootout", serviceTarget]
    try? launchctl.run()
  }
}

let app = NSApplication.shared
let broods = Broods()
app.delegate = broods
app.setActivationPolicy(.accessory)
app.run()
