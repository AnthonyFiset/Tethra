//! Opens a web page in the system's browser.
//!
//! The address can come from whatever a program printed in a terminal. So it
//! is parsed here again, whatever the window made of it, and it reaches the
//! system as one argument of a program. No shell ever reads it.

use std::process::{Command, Stdio};

use tauri::Url;

const REFUSED: &str = "only http(s) URLs can be opened";

/// Opens `target` in the browser. Refuses everything that is not the address
/// of a web page.
///
/// A user name or a password in it is no reason to refuse it: the window asks
/// about those before it calls.
pub fn open(target: &str) -> Result<(), String> {
    let url = web_page(target)?;
    let (program, arguments) = opener(System::CURRENT, &url);
    let mut child = Command::new(program)
        .args(arguments)
        .stdin(Stdio::null())
        .spawn()
        .map_err(|error| error.to_string())?;
    // The opener is done in a moment. Until somebody waits for it, what is
    // left of it stays in the process table.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// The address as the URL parser writes it, if it is one of a web page.
fn web_page(target: &str) -> Result<String, String> {
    // The parser forgives a lot: it trims, drops tabs and line breaks, and
    // takes other slashes or none. What has to be forgiven was not written by
    // the window.
    let written_out = ["http://", "https://"].iter().any(|start| {
        let found = target.get(..start.len());
        found.is_some_and(|found| found.eq_ignore_ascii_case(start))
            // With more slashes the host is empty, and the parser would take
            // what follows them for it.
            && !target[start.len()..].starts_with(['/', '\\'])
    });
    if !written_out || !target.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err(REFUSED.into());
    }
    let url = Url::parse(target).map_err(|_| REFUSED)?;
    let is_web = matches!(url.scheme(), "http" | "https");
    let has_host = url.host_str().is_some_and(|host| !host.is_empty());
    let url = String::from(url);
    // The parser writes a quote as %22. One argument on Windows ends at a
    // space or a quote, so neither may be left.
    let is_one_word = url
        .bytes()
        .all(|byte| byte.is_ascii_graphic() && byte != b'"');
    if is_web && has_host && is_one_word {
        Ok(url)
    } else {
        Err(REFUSED.into())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum System {
    Mac,
    Windows,
    Other,
}

impl System {
    const CURRENT: Self = if cfg!(target_os = "macos") {
        Self::Mac
    } else if cfg!(windows) {
        Self::Windows
    } else {
        Self::Other
    };
}

/// The program that opens `url`, and its arguments.
///
/// Built for every system on every system, so that the tests see all of them.
fn opener(system: System, url: &str) -> (&'static str, Vec<&str>) {
    match system {
        System::Mac => ("open", vec![url]),
        // `start` is a command of cmd.exe, which gives `&`, `|`, `^` and `%` a
        // meaning of their own. This goes to the browser directly.
        System::Windows => ("rundll32.exe", vec!["url.dll,FileProtocolHandler", url]),
        System::Other => ("xdg-open", vec![url]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [System; 3] = [System::Mac, System::Windows, System::Other];

    #[test]
    fn a_web_page_is_handed_on_as_the_parser_writes_it() {
        for (target, url) in [
            ("https://example.com/a?b=c#d", "https://example.com/a?b=c#d"),
            ("http://example.com", "http://example.com/"),
            ("HTTPS://EXAMPLE.com/A", "https://example.com/A"),
            ("http://127.0.0.1:8080/x", "http://127.0.0.1:8080/x"),
            ("http://[::1]:3000/", "http://[::1]:3000/"),
            (
                "https://example.com:443/../a/./b",
                "https://example.com/a/b",
            ),
            ("https://example.com\\@h/", "https://example.com/@h/"),
            // The window asks before it opens these.
            ("https://me:pw@example.com/", "https://me:pw@example.com/"),
            ("https://bank.example@h/", "https://bank.example@h/"),
        ] {
            assert_eq!(web_page(target).as_deref(), Ok(url), "{target:?}");
        }
    }

    #[test]
    fn everything_else_is_refused() {
        for target in [
            "",
            "example.com",
            "//example.com",
            "ftp://example.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "mailto:me@example.com",
            "ssh://example.com",
            "https",
            "https:",
            "httpss://example.com",
            "xhttps://example.com",
            // No host.
            "https://",
            "http://",
            "https://?a",
            "https://#a",
            "https://:443/",
            "https://me@/",
            "https:///example.com",
            "https:////example.com/",
            "https://\\example.com",
            "https:///example.com@h/",
            // What the parser would forgive.
            "https:example.com",
            "https:/example.com",
            "https:\\\\example.com",
            " https://example.com",
            "https://example.com ",
            "https://example.com/a b",
            "https://example.com/a\tb",
            "https://example.com/a\nb",
            "https://example.com/a\r\n-b",
            "https://example.com/\0",
            "https://example.com/\x1b[0m",
            "https://example.com/\x7f",
            "ht\ntps://example.com",
            // Not ASCII: the window sends the encoded form.
            "https://ex\u{e4}mple.com/",
            "https://example.com/\u{202e}gpj.exe",
            "https://example.com/\u{a0}",
            "\u{feff}https://example.com/",
            // Hosts that are none.
            "https://exa mple.com/",
            "https://a|b/",
            "https://a^b/",
            "https://a%00b/",
            "https://example.com:99999/",
            "-a https://example.com",
        ] {
            assert_eq!(web_page(target), Err(REFUSED.to_string()), "{target:?}");
        }
    }

    #[test]
    fn no_shell_reads_the_address() {
        for target in [
            "https://example.com/&calc.exe",
            "https://example.com/a?b=c&d=e|f^g",
            "https://example.com/\"&calc.exe&\"",
            "https://example.com/'a'`b`$(c)",
            "https://example.com/%PATH%/%22",
            "https://example.com/?q=<a>;b,c(d)!*",
            "https://example.com/#\"|\\^",
            "https://a\"b:c\"d@example.com/",
        ] {
            let url = web_page(target).expect(target);
            for system in ALL {
                let (program, arguments) = opener(system, &url);
                // The address is one argument, the last, and starts as one.
                let (last, others) = arguments.split_last().unwrap();
                assert_eq!(*last, url);
                assert!(last.starts_with("https://"), "{last}");
                assert!(
                    last.bytes().all(|b| b.is_ascii_graphic() && b != b'"'),
                    "{last}"
                );
                for word in others.iter().chain([&program]) {
                    assert!(!word.contains("example.com"), "{word}");
                    let word = word.to_ascii_lowercase();
                    for shell in ["cmd", "powershell", "sh", "start", "/c"] {
                        assert!(
                            word != shell && word != format!("{shell}.exe"),
                            "{system:?}: {program} {arguments:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn each_system_has_its_own_opener() {
        let url = "https://example.com/";
        assert_eq!(opener(System::Mac, url), ("open", vec![url]));
        assert_eq!(opener(System::Other, url), ("xdg-open", vec![url]));
        assert_eq!(
            opener(System::Windows, url),
            ("rundll32.exe", vec!["url.dll,FileProtocolHandler", url])
        );
    }
}
