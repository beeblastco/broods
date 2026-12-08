// The one background item of `broods machine setup`. Arguments:
// `<status.json> <paused file> <launchd target> <menu|headless> <log> <service command...>`.
// It runs the service command and restarts it after a crash, shows what the service wrote to
// status.json, pauses it through the paused file and stops everything through launchctl.
import AppKit
import Foundation

let arguments = CommandLine.arguments
guard arguments.count >= 7 else { exit(64) }
let statusURL = URL(fileURLWithPath: arguments[1])
let pausedPath = arguments[2]
let serviceTarget = arguments[3]
let showsMenu = arguments[4] == "menu"
let logPath = arguments[5]
let serviceCommand = Array(arguments[6...])
let restartDelay = 10.0

struct Status: Decodable {
    let state: String
    let sandbox: String
    let detail: String?
}

final class Broods: NSObject, NSApplicationDelegate {
    var item: NSStatusItem?
    let headline = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    let pause = NSMenuItem(title: "", action: #selector(togglePause), keyEquivalent: "")
    var service: Process?
    var stopping = false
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
        menu.addItem(headline)
        menu.addItem(.separator())
        pause.target = self
        menu.addItem(pause)
        let stop = NSMenuItem(title: "Stop Broods on this Mac", action: #selector(stopAll), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item?.menu = menu
        refresh()
        Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in self.refresh() }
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
        // Exit 0 is a refusal a restart cannot fix, such as a revoked key.
        process.terminationHandler = { ended in
            DispatchQueue.main.async {
                if ended.terminationStatus != 0 || ended.terminationReason == .uncaughtSignal {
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

    func refresh() {
        let status = (try? Data(contentsOf: statusURL)).flatMap {
            try? JSONDecoder().decode(Status.self, from: $0)
        }
        let state = service?.isRunning == true ? (status?.state ?? "starting") : "stopped"
        let line = "\(status?.sandbox ?? "Broods"): \(state)" + (status?.detail.map { " (\($0))" } ?? "")
        if line == shown { return }
        shown = line
        headline.title = line
        pause.title = state == "stopped" ? "Start" : state == "paused" ? "Resume" : "Pause"
        let symbol = state == "connected" ? "desktopcomputer" : "desktopcomputer.trianglebadge.exclamationmark"
        item?.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: line)
        item?.button?.toolTip = line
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
