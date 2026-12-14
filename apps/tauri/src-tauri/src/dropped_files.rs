//! Files dropped on a window whose contents the page itself reads.
//!
//! The system gives the window the paths of a drop, and the page of that
//! window may have each of those read, once, until the next drop. Any other
//! path is refused: the page shows what programs and hosts print, and no text
//! in it may lead to a file of this computer.

use std::{
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
};

use tauri::{DragDropEvent, State, Window, WindowEvent, ipc::Response};

use crate::{AppState, session_cmds::refuse_locked};

/// The largest file that is read. The page takes themes, which are a few
/// thousand bytes; one byte more tells it that a file is too large.
const MOST: u64 = 256 * 1024 + 1;

/// The window of the last drop, and its paths that were not read yet.
#[derive(Default)]
pub struct DroppedFiles(Mutex<(String, Vec<PathBuf>)>);

impl DroppedFiles {
    pub fn note(&self, window: &str, event: &WindowEvent) {
        if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            self.remember(window, paths);
        }
    }

    fn remember(&self, window: &str, paths: &[PathBuf]) {
        let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        *last = (window.to_owned(), paths.to_vec());
    }

    fn read(&self, window: &str, path: &Path) -> Result<Vec<u8>, String> {
        {
            let mut last = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            let (dropped_on, paths) = &mut *last;
            let known = paths.iter().position(|dropped| dropped == path);
            let Some(at) = known.filter(|_| dropped_on == window) else {
                return Err("this file was not dropped on the window".into());
            };
            paths.swap_remove(at);
        }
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
    window: Window,
    state: State<'_, AppState>,
    dropped: State<'_, DroppedFiles>,
    path: PathBuf,
) -> Result<Response, String> {
    refuse_locked(&state.manager)?;
    dropped.read(window.label(), &path).map(Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_file_of_the_last_drop_is_read_and_once() {
        let dir = std::env::temp_dir().join(format!("tethra-dropped-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let [theme, other, large] = ["theme.yaml", "other", "large"].map(|name| dir.join(name));
        std::fs::write(&theme, "accent: '#112233'").unwrap();
        std::fs::write(&other, "other").unwrap();
        std::fs::write(&large, vec![b'a'; 1024 * 1024]).unwrap();

        let dropped = DroppedFiles::default();
        assert!(dropped.read("main", &theme).is_err());
        dropped.remember("main", &[theme.clone(), large.clone(), dir.clone()]);
        assert!(dropped.read("workspace-2", &theme).is_err());
        assert_eq!(dropped.read("main", &theme).unwrap(), b"accent: '#112233'");
        assert!(dropped.read("main", &theme).is_err());
        assert_eq!(dropped.read("main", &large).unwrap().len() as u64, MOST);
        assert!(dropped.read("main", &dir).is_err());
        assert!(dropped.read("main", &other).is_err());
        dropped.remember("main", &[theme.clone(), other.clone()]);
        assert!(
            dropped
                .read("main", &dir.join("../x/../theme.yaml"))
                .is_err()
        );
        dropped.remember("main", std::slice::from_ref(&other));
        assert!(dropped.read("main", &theme).is_err());
        assert_eq!(dropped.read("main", &other).unwrap(), b"other");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
