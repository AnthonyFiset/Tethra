//! SFTP session wrapper over `russh-sftp`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use russh::{Channel, Disconnect};
use russh_sftp::client::SftpSession as RawSftp;
use russh_sftp::protocol::{FileType as RawFileType, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use super::links::Link;
use crate::{Error, Result};

const CHUNK: usize = 64 * 1024;

/// How deep folders may lie in each other in a folder that is saved, and how
/// much there may be in it. A host can list a folder inside a folder for ever,
/// on purpose or by a mount that leads back to where it is.
const TREE_DEPTH_MAX: usize = 128;
const TREE_MAX: usize = 1_000_000;

/// Where a transfer goes on that was broken off: behind what has arrived.
///
/// `counted` is what the earlier try counted. Its last pieces were still on
/// their way, so that can be more than what is there. A file that is shorter
/// at its source than either is another one by now, and begins again.
fn goes_on_at(counted: u64, arrived: Option<u64>, source: Option<u64>) -> u64 {
    let arrived = arrived.unwrap_or(0);
    if source.is_some_and(|source| source < counted.max(arrived)) {
        return 0;
    }
    counted.min(arrived)
}

/// Whether what a host lists in a folder is the name of something in it. One
/// with a slash leads elsewhere, here as well as there: what is saved as
/// `../.zshrc` is not in the folder that a person has chosen for it.
fn is_name(listed: &str) -> bool {
    let leads_on = |c| matches!(c, '/' | '\0') || cfg!(windows) && matches!(c, '\\' | ':');
    !matches!(listed, "" | "." | "..") && !listed.contains(leads_on)
}

/// Portable file type for directory listings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteFileType {
    File,
    Dir,
    Symlink,
    Other,
}

impl From<RawFileType> for RemoteFileType {
    fn from(value: RawFileType) -> Self {
        match value {
            RawFileType::File => Self::File,
            RawFileType::Dir => Self::Dir,
            RawFileType::Symlink => Self::Symlink,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RemoteDirEntry {
    pub name: String,
    pub file_type: RemoteFileType,
    pub size: Option<u64>,
    pub modified_unix: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct RemoteFileStat {
    pub file_type: RemoteFileType,
    pub size: Option<u64>,
    pub modified_unix: Option<u32>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TransferProgress {
    pub bytes_transferred: u64,
    pub total_bytes: Option<u64>,
}

/// Aggregate progress for a recursive folder transfer.
#[derive(Debug, Clone, Default)]
pub struct TreeTransferProgress {
    pub bytes_transferred: u64,
    pub total_bytes: Option<u64>,
    pub files_done: u64,
    pub files_total: u64,
    pub current_file: Option<String>,
}

/// Result of a recursive transfer (partial trees allowed).
#[derive(Debug, Clone, Default)]
pub struct TreeTransferResult {
    pub bytes_transferred: u64,
    pub files_done: u64,
    pub files_total: u64,
    pub failures: Vec<String>,
    pub notes: Vec<String>,
    pub cancelled: bool,
}

/// Cooperative cancellation handle for long-running transfers.
#[derive(Clone, Debug)]
pub struct TransferControl {
    cancelled: Arc<AtomicBool>,
}

impl TransferControl {
    pub fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    /// Returns soon after it has been cancelled.
    async fn cancelled(&self) {
        while !self.is_cancelled() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

impl Default for TransferControl {
    fn default() -> Self {
        Self::new()
    }
}

/// High-level SFTP session. Owns the underlying SSH connection.
pub struct SftpSession {
    sftp: RawSftp,
    link: Arc<Link>,
}

impl SftpSession {
    pub(super) async fn new(link: Arc<Link>, channel: Channel<russh::client::Msg>) -> Result<Self> {
        let sftp = RawSftp::new(channel.into_stream())
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;
        Ok(Self { sftp, link })
    }

    /// What is in a folder. Every name is that of one thing in it, and can be
    /// joined to another folder.
    pub async fn list(&self, path: impl AsRef<Path>) -> Result<Vec<RemoteDirEntry>> {
        let (entries, strays) = self.list_with_strays(path.as_ref()).await?;
        if !strays.is_empty() {
            tracing::warn!(count = strays.len(), "a host lists what is in no folder");
        }
        Ok(entries)
    }

    /// The same, and what else the host has listed: see [`is_name`].
    async fn list_with_strays(&self, path: &Path) -> Result<(Vec<RemoteDirEntry>, Vec<String>)> {
        let path = path_to_str(path)?;
        let entries = self
            .sftp
            .read_dir(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;

        let (mut out, mut strays) = (Vec::new(), Vec::new());
        for entry in entries {
            let name = entry.file_name();
            if is_name(&name) {
                out.push(entry_from_metadata(name, entry.metadata()));
            } else {
                strays.push(name);
            }
        }
        Ok((out, strays))
    }

    pub async fn stat(&self, path: impl AsRef<Path>) -> Result<RemoteFileStat> {
        let path = path_to_str(path.as_ref())?;
        let meta = self
            .sftp
            .metadata(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;
        Ok(stat_from_metadata(meta))
    }

    pub async fn mkdir(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path_to_str(path.as_ref())?;
        self.sftp
            .create_dir(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))
    }

    pub async fn remove_file(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path_to_str(path.as_ref())?;
        self.sftp
            .remove_file(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))
    }

    pub async fn remove_dir(&self, path: impl AsRef<Path>) -> Result<()> {
        let path = path_to_str(path.as_ref())?;
        self.sftp
            .remove_dir(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))
    }

    pub async fn rename(&self, from: impl AsRef<Path>, to: impl AsRef<Path>) -> Result<()> {
        let from = path_to_str(from.as_ref())?;
        let to = path_to_str(to.as_ref())?;
        self.sftp
            .rename(from, to)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))
    }

    pub async fn get(&self, remote: impl AsRef<Path>, local: impl AsRef<Path>) -> Result<()> {
        self.get_with(remote, local, 0, &TransferControl::new(), |_| Ok(()))
            .await
            .map(|_| ())
    }

    pub async fn put(&self, local: impl AsRef<Path>, remote: impl AsRef<Path>) -> Result<()> {
        self.put_with(local, remote, 0, &TransferControl::new(), |_| Ok(()))
            .await
            .map(|_| ())
    }

    /// Download a file. With an `offset` the part before it is there already:
    /// see [`goes_on_at`].
    pub async fn get_with<F>(
        &self,
        remote: impl AsRef<Path>,
        local: impl AsRef<Path>,
        offset: u64,
        control: &TransferControl,
        mut on_progress: F,
    ) -> Result<u64>
    where
        F: FnMut(TransferProgress) -> Result<()>,
    {
        let remote = path_to_str(remote.as_ref())?;
        let local = local.as_ref();

        let mut remote_file = self
            .sftp
            .open(remote)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;

        let total_bytes = remote_file.metadata().await.ok().and_then(|meta| meta.size);
        let arrived = tokio::fs::metadata(local).await.ok().map(|meta| meta.len());
        let offset = goes_on_at(offset, arrived, total_bytes);

        if offset > 0 {
            remote_file
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| Error::Sftp(e.to_string()))?;
        }

        let mut local_file = if offset == 0 {
            tokio::fs::File::create(local).await?
        } else {
            let mut file = tokio::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .read(true)
                .truncate(false)
                .open(local)
                .await?;
            file.seek(std::io::SeekFrom::Start(offset)).await?;
            file
        };

        let mut transferred = offset;
        let mut buf = vec![0u8; CHUNK];
        loop {
            if control.is_cancelled() {
                // What has come is on the disk when the next try looks for it.
                local_file.flush().await?;
                return Err(Error::TransferCancelled);
            }

            let n = remote_file
                .read(&mut buf)
                .await
                .map_err(|e| Error::Sftp(e.to_string()))?;
            if n == 0 {
                break;
            }
            local_file.write_all(&buf[..n]).await?;
            transferred += n as u64;
            on_progress(TransferProgress {
                bytes_transferred: transferred,
                total_bytes,
            })?;
        }
        local_file.flush().await?;
        Ok(transferred)
    }

    /// Upload a file. With an `offset` the host has the part before it
    /// already, or so the earlier try counted: see [`goes_on_at`].
    pub async fn put_with<F>(
        &self,
        local: impl AsRef<Path>,
        remote: impl AsRef<Path>,
        offset: u64,
        control: &TransferControl,
        mut on_progress: F,
    ) -> Result<u64>
    where
        F: FnMut(TransferProgress) -> Result<()>,
    {
        let remote = path_to_str(remote.as_ref())?;
        let local = local.as_ref();

        let local_len = tokio::fs::metadata(local).await?.len();
        let total_bytes = Some(local_len);
        let offset = match offset {
            0 => 0,
            counted => {
                let arrived = self
                    .sftp
                    .metadata(remote)
                    .await
                    .ok()
                    .and_then(|meta| meta.size);
                goes_on_at(counted, arrived, total_bytes)
            }
        };

        let mut local_file = tokio::fs::File::open(local).await?;
        if offset > 0 {
            local_file.seek(std::io::SeekFrom::Start(offset)).await?;
        }

        let flags = if offset == 0 {
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE
        } else {
            OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::READ
        };

        let mut remote_file = self
            .sftp
            .open_with_flags(remote, flags)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;

        if offset > 0 {
            remote_file
                .seek(std::io::SeekFrom::Start(offset))
                .await
                .map_err(|e| Error::Sftp(e.to_string()))?;
        }

        let mut transferred = offset;
        let mut buf = vec![0u8; CHUNK];
        loop {
            if control.is_cancelled() {
                return Err(Error::TransferCancelled);
            }

            let n = local_file.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            remote_file
                .write_all(&buf[..n])
                .await
                .map_err(|e| Error::Sftp(e.to_string()))?;
            transferred += n as u64;
            on_progress(TransferProgress {
                bytes_transferred: transferred,
                total_bytes,
            })?;
        }
        remote_file
            .flush()
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;
        Ok(transferred)
    }

    /// Upload a local directory tree to `remote_root` (created if missing).
    /// Skips symlinks; continues after per-file failures.
    pub async fn put_tree<F>(
        &self,
        local_root: impl AsRef<Path>,
        remote_root: impl AsRef<Path>,
        control: &TransferControl,
        mut on_progress: F,
    ) -> Result<TreeTransferResult>
    where
        F: FnMut(TreeTransferProgress) -> Result<()>,
    {
        let local_root = local_root.as_ref().to_path_buf();
        let remote_root = remote_root.as_ref().to_path_buf();

        let mut plan: Vec<(PathBuf, PathBuf, bool)> = Vec::new(); // local, remote, is_dir
        let mut notes = Vec::new();
        walk_local_tree(&local_root, &remote_root, &mut plan, &mut notes)?;

        let files_total = plan.iter().filter(|(_, _, is_dir)| !*is_dir).count() as u64;
        let total_bytes = plan
            .iter()
            .filter(|(_, _, is_dir)| !*is_dir)
            .map(|(local, _, _)| std::fs::metadata(local).map(|m| m.len()).unwrap_or(0))
            .sum::<u64>();

        let mut result = TreeTransferResult {
            files_total,
            notes,
            ..Default::default()
        };
        let mut bytes_done = 0u64;

        for (local, remote, is_dir) in plan {
            if control.is_cancelled() {
                result.cancelled = true;
                break;
            }
            let current = remote
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            on_progress(TreeTransferProgress {
                bytes_transferred: bytes_done,
                total_bytes: Some(total_bytes),
                files_done: result.files_done,
                files_total,
                current_file: Some(current.clone()),
            })?;

            if is_dir {
                if let Err(err) = self.mkdir(&remote).await {
                    // It may be there already: OpenSSH says "Failure" then, and no more.
                    let there = self.stat(&remote).await;
                    if !there.is_ok_and(|stat| stat.file_type == RemoteFileType::Dir) {
                        result.failures.push(format!("{}: {err}", remote.display()));
                    }
                }
                continue;
            }

            let file_bytes = match self
                .put_with(&local, &remote, 0, control, |p| {
                    on_progress(TreeTransferProgress {
                        bytes_transferred: bytes_done + p.bytes_transferred,
                        total_bytes: Some(total_bytes),
                        files_done: result.files_done,
                        files_total,
                        current_file: Some(current.clone()),
                    })
                })
                .await
            {
                Ok(n) => n,
                Err(Error::TransferCancelled) => {
                    result.cancelled = true;
                    break;
                }
                Err(err) => {
                    result.failures.push(format!("{}: {err}", remote.display()));
                    continue;
                }
            };
            bytes_done += file_bytes;
            result.files_done += 1;
            result.bytes_transferred = bytes_done;
            on_progress(TreeTransferProgress {
                bytes_transferred: bytes_done,
                total_bytes: Some(total_bytes),
                files_done: result.files_done,
                files_total,
                current_file: Some(current),
            })?;
        }

        Ok(result)
    }

    /// Download a remote directory tree to `local_root` (created if missing).
    pub async fn get_tree<F>(
        &self,
        remote_root: impl AsRef<Path>,
        local_root: impl AsRef<Path>,
        control: &TransferControl,
        mut on_progress: F,
    ) -> Result<TreeTransferResult>
    where
        F: FnMut(TreeTransferProgress) -> Result<()>,
    {
        let remote_root = remote_root.as_ref().to_path_buf();
        let local_root = local_root.as_ref().to_path_buf();

        // Safety: refuse downloading into a path that is the remote path string
        // mirrored onto local in a self-overwrite way when they share a prefix
        // after join — classic "copy into itself" for same-path mistakes.
        if paths_would_nest(&remote_root, &local_root) {
            return Err(Error::InvalidArgument(
                "refusing to download a folder into a path that would overwrite itself".into(),
            ));
        }

        let mut notes = Vec::new();
        let walk = self.walk_remote_tree(&remote_root, &local_root, TREE_MAX, &mut notes);
        let plan = tokio::select! {
            plan = walk => plan?,
            () = control.cancelled() => return Err(Error::TransferCancelled),
        };

        let files_total = plan.iter().filter(|(_, _, is_dir)| !*is_dir).count() as u64;
        let mut total_bytes = 0u64;
        for (remote, _, is_dir) in &plan {
            if control.is_cancelled() {
                return Err(Error::TransferCancelled);
            }
            if *is_dir {
                continue;
            }
            if let Ok(stat) = self.stat(remote).await {
                total_bytes += stat.size.unwrap_or(0);
            }
        }

        let mut result = TreeTransferResult {
            files_total,
            notes,
            ..Default::default()
        };
        let mut bytes_done = 0u64;

        tokio::fs::create_dir_all(&local_root).await?;
        // The files that are saved, by the names that the disk has given them.
        let mut saved = HashSet::new();

        for (remote, local, is_dir) in plan {
            if control.is_cancelled() {
                result.cancelled = true;
                break;
            }
            let current = remote
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            on_progress(TreeTransferProgress {
                bytes_transferred: bytes_done,
                total_bytes: Some(total_bytes),
                files_done: result.files_done,
                files_total,
                current_file: Some(current.clone()),
            })?;

            if is_dir {
                if let Err(err) = tokio::fs::create_dir_all(&local).await {
                    result.failures.push(format!("{}: {err}", local.display()));
                }
                continue;
            }

            if let Some(parent) = local.parent() {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
            // Two names on the host can be one here: `Makefile` and `makefile`,
            // or an accent that is written in two ways.
            if let Ok(there) = tokio::fs::canonicalize(&local).await
                && saved.contains(&there)
            {
                let (remote, there) = (remote.display(), there.display());
                let why = format!("{remote}: here this is the name of {there}, which stays");
                result.failures.push(why);
                continue;
            }

            let file_bytes = match self
                .get_with(&remote, &local, 0, control, |p| {
                    on_progress(TreeTransferProgress {
                        bytes_transferred: bytes_done + p.bytes_transferred,
                        total_bytes: Some(total_bytes),
                        files_done: result.files_done,
                        files_total,
                        current_file: Some(current.clone()),
                    })
                })
                .await
            {
                Ok(n) => n,
                Err(Error::TransferCancelled) => {
                    result.cancelled = true;
                    break;
                }
                Err(err) => {
                    result.failures.push(format!("{}: {err}", remote.display()));
                    continue;
                }
            };
            if let Ok(there) = tokio::fs::canonicalize(&local).await {
                saved.insert(there);
            }
            bytes_done += file_bytes;
            result.files_done += 1;
            result.bytes_transferred = bytes_done;
            on_progress(TreeTransferProgress {
                bytes_transferred: bytes_done,
                total_bytes: Some(total_bytes),
                files_done: result.files_done,
                files_total,
                current_file: Some(current),
            })?;
        }

        Ok(result)
    }

    /// What there is to do to save a folder: remote path, local path, and
    /// whether it is a folder. One comes before what is in it. `most`: how
    /// much may be in it.
    async fn walk_remote_tree(
        &self,
        remote_root: &Path,
        local_root: &Path,
        most: usize,
        notes: &mut Vec<String>,
    ) -> Result<Vec<(PathBuf, PathBuf, bool)>> {
        let mut plan = Vec::new();
        let mut seen = 0;
        let mut folders = vec![(remote_root.to_path_buf(), local_root.to_path_buf(), 0)];
        while let Some((remote_dir, local_dir, depth)) = folders.pop() {
            let (entries, strays) = match self.list_with_strays(&remote_dir).await {
                // One below the first can be closed to this user. It is there,
                // so the host still answers: all the others are saved.
                Err(Error::Sftp(why)) if depth > 0 && self.stat(&remote_dir).await.is_ok() => {
                    notes.push(format!("skipped {}: {why}", remote_dir.display()));
                    continue;
                }
                listed => listed?,
            };
            seen += entries.len() + strays.len();
            if seen > most {
                let folder = remote_root.display();
                let why = format!("{folder} holds more than {most} files and folders");
                return Err(Error::Sftp(why));
            }
            notes.extend(strays.iter().map(|stray| {
                let folder = remote_dir.display();
                format!("skipped {stray:?}, which is not in {folder} though the host says so")
            }));
            plan.push((remote_dir.clone(), local_dir.clone(), true));
            for entry in entries {
                let remote_child = remote_dir.join(&entry.name);
                let local_child = local_dir.join(&entry.name);
                match entry.file_type {
                    RemoteFileType::Dir if depth == TREE_DEPTH_MAX => {
                        let folder = remote_root.display();
                        let why = format!("{folder} has folders more than {depth} deep");
                        return Err(Error::Sftp(why));
                    }
                    RemoteFileType::Dir => folders.push((remote_child, local_child, depth + 1)),
                    RemoteFileType::Symlink => {
                        notes.push(format!("skipped symlink {}", remote_child.display()));
                    }
                    RemoteFileType::File | RemoteFileType::Other => {
                        plan.push((remote_child, local_child, false));
                    }
                }
            }
        }
        Ok(plan)
    }

    pub async fn canonicalize(&self, path: impl AsRef<Path>) -> Result<PathBuf> {
        let path = path_to_str(path.as_ref())?;
        let resolved = self
            .sftp
            .canonicalize(path)
            .await
            .map_err(|e| Error::Sftp(e.to_string()))?;
        Ok(PathBuf::from(resolved))
    }

    /// Ends the connection. What still waits for the host gets an error.
    pub async fn close(&self) -> Result<()> {
        let _ = self.sftp.close().await;
        let _ = self
            .link
            .session
            .disconnect(Disconnect::ByApplication, "", "en")
            .await;
        Ok(())
    }
}

fn entry_from_metadata(name: String, meta: russh_sftp::client::fs::Metadata) -> RemoteDirEntry {
    RemoteDirEntry {
        name,
        file_type: RemoteFileType::from(meta.file_type()),
        size: meta.size,
        modified_unix: meta.mtime,
    }
}

fn stat_from_metadata(meta: russh_sftp::client::fs::Metadata) -> RemoteFileStat {
    RemoteFileStat {
        file_type: RemoteFileType::from(meta.file_type()),
        size: meta.size,
        modified_unix: meta.mtime,
    }
}

fn path_to_str(path: &Path) -> Result<&str> {
    path.to_str()
        .ok_or_else(|| Error::InvalidArgument("path is not valid UTF-8".into()))
}

fn walk_local_tree(
    local_dir: &Path,
    remote_dir: &Path,
    plan: &mut Vec<(PathBuf, PathBuf, bool)>,
    notes: &mut Vec<String>,
) -> Result<()> {
    plan.push((local_dir.to_path_buf(), remote_dir.to_path_buf(), true));
    let entries = std::fs::read_dir(local_dir)?;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == "." || name_str == ".." {
            continue;
        }
        let local_child = entry.path();
        let remote_child = remote_dir.join(&name);
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(err) => {
                notes.push(format!("skipped {}: {err}", local_child.display()));
                continue;
            }
        };
        if meta.file_type().is_symlink() {
            notes.push(format!("skipped symlink {}", local_child.display()));
            continue;
        }
        if meta.is_dir() {
            walk_local_tree(&local_child, &remote_child, plan, notes)?;
        } else if meta.is_file() {
            plan.push((local_child, remote_child, false));
        } else {
            notes.push(format!("skipped special file {}", local_child.display()));
        }
    }
    Ok(())
}

/// Same path string on both sides — refuse (would overwrite the mirrored source).
fn paths_would_nest(remote: &Path, local: &Path) -> bool {
    remote == local
}

// The file browser is exercised against a Unix login shell.
#[cfg(all(test, unix))]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    use super::super::links_tests::time_passes;
    use super::super::test_server::{CLOSED, ENDLESS, FILE, TestServer};
    use super::{SftpSession, TransferControl, goes_on_at};
    use crate::Error;

    /// The file browser on a host whose folders hold what `listing` says.
    async fn browser(
        listing: impl Fn(&str) -> Vec<(String, bool)> + Send + Sync + 'static,
    ) -> (TestServer, SftpSession) {
        let server = TestServer::start().await;
        server.serve_files(listing).await;
        let (manager, host_id) = server.client().await;
        let files = manager.sftp(host_id).await.expect("a file browser");
        (server, files)
    }

    /// Everything below `folder`, with what files hold.
    fn all_in(folder: &Path) -> Vec<(PathBuf, Option<Vec<u8>>)> {
        let mut all = Vec::new();
        for entry in std::fs::read_dir(folder).expect("a folder") {
            let path = entry.expect("an entry").path();
            all.push((path.clone(), std::fs::read(&path).ok()));
            if path.is_dir() {
                all.extend(all_in(&path));
            }
        }
        all.sort();
        all
    }

    /// A host that means harm names files that are not in the folder, such as
    /// one that the next shell of this user reads.
    /// `Makefile` and `makefile` are two files on the host and one on most Macs.
    #[tokio::test]
    async fn no_file_of_a_folder_takes_the_place_of_another() {
        let (_server, files) = browser(|folder| match folder {
            "src" => [
                ("Makefile", false),
                ("makefile", false),
                ("caf\u{e9}", false),
                ("cafe\u{301}", false),
                ("Docs", true),
                ("docs", true),
            ]
            .map(|(name, is_folder)| (name.to_owned(), is_folder))
            .into(),
            _ => vec![("index.md".into(), false)],
        })
        .await;
        let home = tempfile::tempdir().expect("a home");
        let src = home.path().join("src");
        // What an earlier download has saved there is written again.
        for _ in 0..2 {
            let saved = files
                .get_tree("src", &src, &TransferControl::new(), |_| Ok(()))
                .await
                .expect("the folder is saved");
            let there = all_in(&src);
            let there = there.iter().filter(|(_, file)| file.is_some()).count();
            let failed = saved.failures.len();
            assert_eq!(saved.files_done, there as u64, "{:?}", saved.failures);
            assert_eq!(there + failed, 6, "{:?}", saved.failures);
        }
    }

    #[tokio::test]
    async fn what_a_host_lists_is_saved_in_its_folder_and_nowhere_else() {
        let home = tempfile::tempdir().expect("a home");
        let home = home.path();
        std::fs::write(home.join(".zshrc"), "mine").expect("a start-up file");
        let absolute = home.join("absolute").display().to_string();
        let strays = [
            ("../.zshrc", false),
            (&absolute, false),
            ("../up", true),
            ("more/../../.zshrc", false),
            ("more/owl.txt", false),
            ("/", true),
            ("", false),
            ("a\0b", false),
        ];
        let strays = strays.map(|(name, is_folder)| (name.to_owned(), is_folder));
        let count = strays.len();
        let (_server, files) = browser(move |folder| match folder {
            "photos" => [("cat.txt".into(), false), ("more".into(), true)]
                .into_iter()
                .chain(strays.clone())
                .collect(),
            "photos/more" => vec![("dog.txt".into(), false)],
            _ => vec![("stray.txt".into(), false)],
        })
        .await;

        let photos = home.join("photos");
        let saved = files
            .get_tree("photos", &photos, &TransferControl::new(), |_| Ok(()))
            .await
            .expect("the folder is saved");

        let file = Some(FILE.to_vec());
        assert_eq!(
            all_in(home),
            [
                (home.join(".zshrc"), Some(b"mine".to_vec())),
                (photos.clone(), None),
                (photos.join("cat.txt"), file.clone()),
                (photos.join("more"), None),
                (photos.join("more/dog.txt"), file),
            ]
        );
        assert_eq!((saved.files_done, saved.failures.len()), (2, 0));
        // The person is told what was left out.
        assert_eq!(saved.notes.len(), count, "{:?}", saved.notes);
        assert!(saved.notes[0].contains("../.zshrc"), "{:?}", saved.notes);

        // A single file is saved under the name that the list shows.
        let listed = files.list("photos").await.expect("a list");
        let names: Vec<_> = listed.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(names, ["cat.txt", "more"]);
    }

    #[tokio::test]
    async fn a_folder_without_end_is_not_saved() {
        let home = tempfile::tempdir().expect("a home");
        let (_server, files) = browser(|_| vec![("a".into(), true)]).await;

        let deep = home.path().join("deep");
        let saved = files
            .get_tree("deep", &deep, &TransferControl::new(), |_| Ok(()))
            .await;

        assert!(matches!(saved, Err(Error::Sftp(_))), "{saved:?}");
        assert_eq!(all_in(home.path()), []);

        // Neither is one that has no end in breadth.
        let (_server, files) = browser(|_| nine_folders()).await;
        let mut notes = Vec::new();
        let walk = files.walk_remote_tree(Path::new("wide"), &deep, 500, &mut notes);
        let walked = walk.await;
        let Err(Error::Sftp(why)) = walked else {
            panic!("{walked:?}");
        };
        assert_eq!(why, "wide holds more than 500 files and folders");
    }

    #[tokio::test]
    async fn a_folder_that_is_closed_is_left_out_and_the_rest_is_saved() {
        let home = tempfile::tempdir().expect("a home");
        let photos = home.path().join("photos");
        let (_server, files) = browser(|folder| match folder {
            "photos" => vec![
                (CLOSED.into(), true),
                ("cat.txt".into(), false),
                ("open".into(), true),
            ],
            _ => vec![("dog.txt".into(), false)],
        })
        .await;

        let saved = files
            .get_tree("photos", &photos, &TransferControl::new(), |_| Ok(()))
            .await
            .expect("the rest is saved");
        assert_eq!((saved.files_done, saved.failures.len()), (2, 0));
        assert!(photos.join("open/dog.txt").exists());
        assert!(!photos.join(CLOSED).exists());
        let [note] = &saved.notes[..] else {
            panic!("{:?}", saved.notes);
        };
        assert!(note.starts_with("skipped photos/closed: "), "{note}");

        // The one that a person has chosen cannot be left out.
        let saved = files
            .get_tree(CLOSED, &photos, &TransferControl::new(), |_| Ok(()))
            .await;
        assert!(matches!(saved, Err(Error::Sftp(_))), "{saved:?}");
    }

    fn nine_folders() -> Vec<(String, bool)> {
        (1..10).map(|name| (name.to_string(), true)).collect()
    }

    #[tokio::test]
    async fn a_transfer_can_be_given_up_while_the_host_lists() {
        let home = tempfile::tempdir().expect("a home");
        // Not deep, and still more than anybody can wait for.
        let (_server, files) = browser(|folder| {
            let is_deep = folder.matches('/').count() > 20;
            if is_deep { Vec::new() } else { nine_folders() }
        })
        .await;

        let control = TransferControl::new();
        let gives_up = control.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            gives_up.cancel();
        });
        let wide = home.path().join("wide");
        let saved = files.get_tree("wide", &wide, &control, |_| Ok(()));
        let saved = tokio::time::timeout(Duration::from_secs(10), saved).await;

        let saved = saved.expect("it goes on after it was given up");
        assert!(matches!(saved, Err(Error::TransferCancelled)), "{saved:?}");
        assert_eq!(all_in(home.path()), []);
    }

    /// Its tab is closed, or the app is locked, and the host still lists.
    #[tokio::test]
    async fn a_file_browser_can_be_closed_at_any_time() {
        let (_server, files) = browser(|_| nine_folders()).await;
        let files = Arc::new(files);
        let asks = Arc::clone(&files);
        let listing = tokio::spawn(async move { asks.list(ENDLESS).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!listing.is_finished(), "{listing:?}");

        files.close().await.expect("it closes");

        // What was asked last is never answered, and is waited for a while.
        time_passes(Duration::from_secs(11)).await;
        let listed = tokio::time::timeout(Duration::from_secs(5), listing).await;
        let listed = listed.expect("it goes on after that").expect("no panic");
        assert!(matches!(listed, Err(Error::Sftp(_))), "{listed:?}");
    }

    #[test]
    fn a_transfer_goes_on_behind_what_is_there_and_was_counted() {
        for (counted, arrived, source, from, why) in [
            (
                0,
                Some(700),
                Some(1000),
                0,
                "a first try takes no notice of an older file",
            ),
            (700, Some(700), Some(1000), 700, "all of it arrived"),
            (700, Some(400), Some(1000), 400, "the last pieces did not"),
            (
                1000,
                Some(400),
                Some(1000),
                400,
                "nothing was missing but what was on its way",
            ),
            (
                400,
                Some(700),
                Some(1000),
                400,
                "somebody else wrote there as well",
            ),
            (700, None, Some(1000), 0, "the file is gone"),
            (
                700,
                Some(700),
                Some(500),
                0,
                "another file is at the source by now",
            ),
            (
                400,
                Some(700),
                Some(500),
                0,
                "what is there would stand out behind it",
            ),
            (
                700,
                Some(700),
                None,
                700,
                "a source that does not say how long it is",
            ),
        ] {
            assert_eq!(goes_on_at(counted, arrived, source), from, "{why}");
        }
    }
}
