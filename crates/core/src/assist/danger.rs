//! Commands Assist must not offer as a one-click Run.
//!
//! The check is a warning, not a block on Insert. The user still decides.
//! It looks at command words, not at text that merely mentions them.

/// A short warning when `command` would destroy data or take the machine down.
/// `None` when nothing in it looks destructive.
pub fn destructive_warning(command: &str) -> Option<&'static str> {
    let folded = command.to_ascii_lowercase();
    let compact: String = folded.chars().filter(|c| !c.is_whitespace()).collect();
    if compact.contains(":(){:|:&};:") {
        return Some("This is a fork bomb. It will hang the machine.");
    }
    for segment in split_segments(&folded) {
        let words = command_words(segment);
        if words.is_empty() {
            continue;
        }
        if let Some(warning) = warning_for(&words, segment) {
            return Some(warning);
        }
    }
    None
}

fn split_segments(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let split = bytes[i] == b'\n'
            || bytes[i] == b';'
            || bytes[i] == b'|'
            || (bytes[i] == b'&' && bytes.get(i + 1) == Some(&b'&'));
        if split {
            out.push(&text[start..i]);
            if bytes[i] == b'&' {
                i += 1;
            }
            start = i + 1;
        }
        i += 1;
    }
    out.push(&text[start..]);
    out
}

/// Words of one pipeline stage, after a leading `sudo` and `NAME=value`.
fn command_words(segment: &str) -> Vec<&str> {
    let mut words: Vec<&str> = segment.split_whitespace().collect();
    while words
        .first()
        .is_some_and(|word| word.contains('=') && !word.starts_with('='))
    {
        words.remove(0);
    }
    if words.first().is_some_and(|word| *word == "sudo") {
        words.remove(0);
        while words.first().is_some_and(|word| word.starts_with('-')) {
            words.remove(0);
        }
    }
    if words.first().is_some_and(|word| *word == "command") {
        words.remove(0);
    }
    words
}

fn warning_for(words: &[&str], segment: &str) -> Option<&'static str> {
    let program = words.first().copied().unwrap_or("");
    let program = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let flags = words.iter().skip(1).copied().collect::<Vec<_>>();
    match program {
        "rm" | "rmdir"
            if flags
                .iter()
                .any(|flag| is_recursive(flag) || is_force(flag)) =>
        {
            Some("This deletes files. Run only if that is what you want.")
        }
        "mkfs" | "mkfs.ext4" | "mkfs.xfs" | "mkfs.btrfs" | "wipefs" | "shred" => {
            Some("This can erase a disk. Run only if that is what you want.")
        }
        "dd" if segment.contains("of=/dev/") || segment.contains("of=/dev") => {
            Some("This can overwrite a disk. Run only if that is what you want.")
        }
        "shutdown" | "reboot" | "poweroff" | "halt" => Some("This stops or restarts the machine."),
        "chmod" if flags.iter().any(|flag| is_recursive(flag)) => {
            Some("This changes permissions on a whole tree.")
        }
        "git" if git_destructive(&flags) => {
            Some("This throws away git history or uncommitted files.")
        }
        "drop" | "truncate" => Some("This destroys database data."),
        "kubectl" | "oc" if flags.first() == Some(&"delete") => {
            Some("This deletes cluster resources.")
        }
        "docker" | "podman"
            if flags
                .first()
                .is_some_and(|flag| matches!(*flag, "rm" | "rmi" | "system" | "volume")) =>
        {
            Some("This deletes containers, images, or volumes.")
        }
        "format" | "diskpart" => Some("This can erase a disk."),
        "del" | "erase"
            if flags
                .iter()
                .any(|flag| flag.starts_with("/f") || flag.starts_with("/s")) =>
        {
            Some("This deletes files. Run only if that is what you want.")
        }
        "remove-item" | "ri" | "rmdir"
            if flags.iter().any(|flag| {
                let flag = flag.trim_start_matches('-');
                flag == "recurse" || flag == "force" || flag == "r" || flag == "f"
            }) =>
        {
            Some("This deletes files. Run only if that is what you want.")
        }
        _ => None,
    }
}

fn is_recursive(flag: &str) -> bool {
    flag == "-r"
        || flag == "-R"
        || flag == "--recursive"
        || flag.starts_with('-') && flag.contains('r') && !flag.starts_with("--")
        || flag.starts_with('-') && flag.contains('R') && !flag.starts_with("--")
}

fn is_force(flag: &str) -> bool {
    flag == "-f"
        || flag == "--force"
        || (flag.starts_with('-') && !flag.starts_with("--") && flag.contains('f'))
}

fn git_destructive(flags: &[&str]) -> bool {
    match flags.first().copied() {
        Some("reset") => flags.iter().any(|flag| flag.contains("hard")),
        Some("clean") => flags
            .iter()
            .any(|flag| flag.contains('f') || flag.contains('d') || *flag == "--force"),
        Some("checkout") => flags.iter().any(|flag| *flag == "--force" || *flag == "-f"),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_commands_are_quiet() {
        assert_eq!(destructive_warning("ls -la"), None);
        assert_eq!(destructive_warning("du -ah . | sort -h | tail -n 10"), None);
        assert_eq!(destructive_warning("echo rm -rf /tmp"), None);
        assert_eq!(destructive_warning("git status"), None);
        assert_eq!(destructive_warning("rm file.txt"), None);
    }

    #[test]
    fn destructive_commands_warn_including_sudo_and_a_pipeline() {
        assert!(destructive_warning("sudo rm -rf /var/log").is_some());
        assert!(destructive_warning("cd /tmp && rm -rf build").is_some());
        assert!(destructive_warning("dd if=/dev/zero of=/dev/sda").is_some());
        assert!(destructive_warning("git reset --hard HEAD").is_some());
        assert!(destructive_warning("DROP TABLE users").is_some());
        assert!(destructive_warning("Remove-Item -Recurse -Force C:\\temp").is_some());
        assert!(destructive_warning("shutdown -h now").is_some());
    }
}
