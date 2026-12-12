// Loads a page in a real WKWebView (the engine the Mac app uses), runs one
// script in it, writes what the script returned and a picture of the page.
//
//   webkit-probe <url> <script.js> <arg-file> <result-file> <picture.png>
//
// The script is the body of an async function with one parameter, `arg`, the
// text of <arg-file>. Its return value (a string) goes to <result-file>.
// Lines on stdout say what happened: LOADED, RESULT, JS_ERROR, NAV_FAIL,
// TIMEOUT, PICTURE. Exit status: 0 result written, 3 timeout, 4 load failed,
// 5 the script threw.
//
// The page can reach the server it was loaded from and nothing else: every
// other request is blocked before it is made. The compiled rules for that go
// into a folder "webkit-rules" beside <result-file>.
//
// Two variables of the environment serve scripts/glyph-rig:
//   REPLAY_PROBE_SCALE  device pixels per CSS pixel, whatever the Mac's screen has
//   REPLAY_PROBE_SNAPS  a folder; the page can then ask for pictures on the way:
//                       await webkit.messageHandlers.snap.postMessage("name")
//
// Built with swiftc by scripts/replay/run.mjs, for the replays and the glyph rig.
import AppKit
import WebKit

setbuf(stdout, nil)
let arguments = CommandLine.arguments
guard arguments.count == 6 else {
    print("usage: webkit-probe <url> <script.js> <arg-file> <result-file> <picture.png>")
    exit(2)
}
let pageURL = arguments[1]
let scriptPath = arguments[2]
let argPath = arguments[3]
let resultPath = arguments[4]
let picturePath = arguments[5]
let environment = ProcessInfo.processInfo.environment
let timeLimit = Double(environment["REPLAY_PROBE_TIMEOUT"] ?? "") ?? 120

/// Content rules that block every request except those to the server `url`
/// is on (pages, scripts, fonts and the dev server's socket alike). Nil for a
/// URL that names no server by a host name or an IPv4 address.
func ownServerOnly(_ url: URL) -> String? {
    guard let scheme = url.scheme, let host = url.host, !host.isEmpty, !host.contains(":") else { return nil }
    let server = NSRegularExpression.escapedPattern(for: host + (url.port.map { ":\($0)" } ?? ""))
    let socket = scheme == "https" ? "wss" : "ws"
    func allow(_ prefix: String) -> [String: Any] {
        return ["trigger": ["url-filter": "^" + prefix], "action": ["type": "ignore-previous-rules"]]
    }
    let rules: [[String: Any]] = [
        ["trigger": ["url-filter": ".*"], "action": ["type": "block"]],
        allow("\(scheme)://\(server)/"),
        allow("\(socket)://\(server)/"),
        // Not requests to anywhere: content the page holds itself.
        allow("data:"),
        allow("blob:"),
    ]
    guard let json = try? JSONSerialization.data(withJSONObject: rules) else { return nil }
    return String(data: json, encoding: .utf8)
}

final class Probe: NSObject, WKNavigationDelegate, NSApplicationDelegate, WKScriptMessageHandlerWithReply {
    var web: WKWebView!
    var window: NSWindow!
    var started = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.main.asyncAfter(deadline: .now() + timeLimit) {
            print("TIMEOUT after \(Int(timeLimit)) s")
            exit(3)
        }
        guard let url = URL(string: pageURL), let rules = ownServerOnly(url) else {
            print("NAV_FAIL not the URL of a server, by host name or IPv4 address: \(pageURL)")
            exit(4)
        }
        // The compiled rules are kept beside the result, never in the user's
        // WebKit data.
        let folder = URL(fileURLWithPath: resultPath).deletingLastPathComponent()
            .appendingPathComponent("webkit-rules", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard let store = WKContentRuleListStore(url: folder) else {
            print("NAV_FAIL no place for the request rules: \(folder.path)")
            exit(4)
        }
        store.compileContentRuleList(forIdentifier: "own-server-only", encodedContentRuleList: rules) {
            list, error in
            // Without its rules the page is not opened at all.
            guard let list = list else {
                print("NAV_FAIL the request rules did not compile: \(String(describing: error))")
                exit(4)
            }
            self.open(url, blocking: list)
        }
    }

    func open(_ url: URL, blocking rules: WKContentRuleList) {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(rules)
        // Nothing the page stores outlives this process or touches the user's
        // WebKit data.
        configuration.websiteDataStore = .nonPersistent()
        // A window nobody looks at must still run timers and frames at full
        // rate, or the page under test shows stale state. These switches have
        // to be set before the view exists.
        configuration.preferences.setValue(false, forKey: "hiddenPageDOMTimerThrottlingEnabled")
        configuration.preferences.setValue(false, forKey: "pageVisibilityBasedProcessSuppressionEnabled")
        // The mock backend must not write its own demo session into the
        // terminal the script is about to fill.
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: "window.__tethraSkipFixture = true;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true))
        // The request rules do not see WebRTC, which opens sockets of its own.
        configuration.userContentController.addUserScript(
            WKUserScript(
                source: "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: false))
        if environment["REPLAY_PROBE_SNAPS"] != nil {
            configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "snap")
        }
        let frame = NSRect(x: 0, y: 0, width: 1440, height: 900)
        web = WKWebView(frame: frame, configuration: configuration)
        web.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        web.navigationDelegate = self
        if let scale = Double(environment["REPLAY_PROBE_SCALE"] ?? "") {
            let override = NSSelectorFromString("_setOverrideDeviceScaleFactor:")
            guard web.responds(to: override) else {
                print("NAV_FAIL this WebKit has no override of the device scale")
                exit(4)
            }
            typealias SetScale = @convention(c) (AnyObject, Selector, CGFloat) -> Void
            unsafeBitCast(web.method(for: override), to: SetScale.self)(web, override, CGFloat(scale))
        }
        window = NSWindow(
            contentRect: NSRect(x: 60, y: 60, width: 1440, height: 900),
            styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "Tethra replay (closes itself)"
        window.contentView = web
        if environment["REPLAY_PROBE_VISIBLE"] != "1" {
            // Fully transparent and click-through: invisible to the person at
            // the Mac, yet an on-screen window, so WebKit keeps painting it.
            window.alphaValue = 0.0
            window.ignoresMouseEvents = true
            window.hasShadow = false
        }
        window.orderFrontRegardless()
        web.load(URLRequest(url: url))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        print("NAV_FAIL \(error.localizedDescription)")
        exit(4)
    }

    func webView(
        _ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        print("NAV_FAIL \(error.localizedDescription)")
        exit(4)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if started { return }
        started = true
        print("LOADED")
        run()
    }

    /// Writes the page as it is now to `path`; `done` gets its size, or why not.
    func takePicture(_ path: String, done: @escaping (String) -> Void) {
        web.takeSnapshot(with: WKSnapshotConfiguration()) { image, error in
            guard let image = image, let tiff = image.tiffRepresentation,
                let bitmap = NSBitmapImageRep(data: tiff),
                let png = bitmap.representation(using: .png, properties: [:])
            else { return done("failed \(String(describing: error))") }
            try? png.write(to: URL(fileURLWithPath: path))
            done("\(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
        }
    }

    func userContentController(
        _ controller: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let name = (message.body as? String ?? "").replacingOccurrences(of: "/", with: "_")
        guard let folder = environment["REPLAY_PROBE_SNAPS"], !name.isEmpty else {
            return replyHandler(nil, "a picture needs a name")
        }
        takePicture("\(folder)/\(name).png") { said in
            said.hasPrefix("failed") ? replyHandler(nil, said) : replyHandler(said, nil)
        }
    }

    func run() {
        guard let script = try? String(contentsOfFile: scriptPath, encoding: .utf8),
            let arg = try? String(contentsOfFile: argPath, encoding: .utf8)
        else {
            print("JS_ERROR cannot read the script or its argument")
            exit(5)
        }
        web.callAsyncJavaScript(script, arguments: ["arg": arg], in: nil, in: .page) { result in
            var status: Int32 = 0
            switch result {
            case .success(let value):
                let text = value as? String ?? String(describing: value)
                do {
                    try text.write(toFile: resultPath, atomically: true, encoding: .utf8)
                    print("RESULT \(text.utf8.count) bytes")
                } catch {
                    print("JS_ERROR cannot write the result: \(error.localizedDescription)")
                    status = 5
                }
            case .failure(let error):
                print("JS_ERROR \(error)")
                status = 5
            }
            self.takePicture(picturePath) { said in
                print("PICTURE \(said)")
                exit(status)
            }
        }
    }
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
let probe = Probe()
application.delegate = probe
application.run()
