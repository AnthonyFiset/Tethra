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
// Built by scripts/replay.mjs with swiftc; nothing else depends on it.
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

final class Probe: NSObject, WKNavigationDelegate, NSApplicationDelegate {
    var web: WKWebView!
    var window: NSWindow!
    var started = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        let configuration = WKWebViewConfiguration()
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
        let frame = NSRect(x: 0, y: 0, width: 1440, height: 900)
        web = WKWebView(frame: frame, configuration: configuration)
        web.setValue(false, forKey: "windowOcclusionDetectionEnabled")
        web.navigationDelegate = self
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
        guard let url = URL(string: pageURL) else {
            print("NAV_FAIL not a URL: \(pageURL)")
            exit(4)
        }
        web.load(URLRequest(url: url))
        DispatchQueue.main.asyncAfter(deadline: .now() + timeLimit) {
            print("TIMEOUT after \(Int(timeLimit)) s")
            exit(3)
        }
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
            self.web.takeSnapshot(with: WKSnapshotConfiguration()) { image, error in
                if let image = image, let tiff = image.tiffRepresentation,
                    let bitmap = NSBitmapImageRep(data: tiff),
                    let png = bitmap.representation(using: .png, properties: [:])
                {
                    try? png.write(to: URL(fileURLWithPath: picturePath))
                    print("PICTURE \(bitmap.pixelsWide)x\(bitmap.pixelsHigh)")
                } else {
                    print("PICTURE failed \(String(describing: error))")
                }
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
