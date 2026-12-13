//! Files dropped on a window whose contents the page itself reads.
//!
//! The system gives the window the paths of a drop, and the page may have one
//! of those read. Any other path is refused: the page shows what programs and
//! hosts print, and no text in it may lead to a file of this computer.

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

use tauri::{DragDropEvent, State, WindowEvent, ipc::Response};

/// The largest file that is read. The page takes themes, which are a few
/// thousand bytes; one byte more tells it that a file is too large.
const MOST: u64 = 256 * 1024 + 1;

/// The paths of the last drop.
#[derive(Default)]
pub struct DroppedFiles(Mutex<Vec<PathBuf>>);

impl DroppedFiles {
    pub fn note(&self, event: &WindowEvent) {
        if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            self.remember(paths);
        }
    }

    fn remember(&self, paths: &[PathBuf]) {
        paths.clone_into(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner));
    }

    fn read(&self, path: &Path) -> Result<Vec<u8>, String> {
        let known = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if !known.iter().any(|dropped| dropped == path) {
            return Err("this file was not dropped on the window".into());
        }
        drop(known);
        // Asked before it is opened: opening a pipe waits for its other end.
        if !std::fs::metadata(path).is_ok_and(|found| found.is_file()) {
            return Err("this is not a file".into());
        }
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|file| file.take(MOST).read_to_end(&mut bytes))
            .map_err(|error| error.to_string())?;
        Ok(bytes)
    }
}

/// The contents of a file of the last drop, cut where no theme is that long.
#[tauri::command]
pub async fn read_dropped_file(
    dropped: State<'_, DroppedFiles>,
    path: PathBuf,
) -> Result<Response, String> {
    dropped.read(&path).map(Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_file_of_the_last_drop_is_read() {
        let dir = std::env::temp_dir().join(format!("tethra-dropped-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let [theme, other, large] = ["theme.yaml", "other", "large"].map(|name| dir.join(name));
        std::fs::write(&theme, "accent: '#112233'").unwrap();
        std::fs::write(&other, "other").unwrap();
        std::fs::write(&large, vec![b'a'; 1024 * 1024]).unwrap();

        let dropped = DroppedFiles::default();
        assert!(dropped.read(&theme).is_err());
        dropped.remember(&[theme.clone(), large.clone(), dir.clone()]);
        assert_eq!(dropped.read(&theme).unwrap(), b"accent: '#112233'");
        assert_eq!(dropped.read(&large).unwrap().len() as u64, MOST);
        assert!(dropped.read(&dir).is_err());
        assert!(dropped.read(&other).is_err());
        assert!(dropped.read(&dir.join("../x/../theme.yaml")).is_err());
        dropped.remember(std::slice::from_ref(&other));
        assert!(dropped.read(&theme).is_err());
        assert_eq!(dropped.read(&other).unwrap(), b"other");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
