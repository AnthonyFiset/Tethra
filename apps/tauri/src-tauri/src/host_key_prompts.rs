//! Asks the user about a host key that nobody has seen before.
//!
//! Several connections can ask at once, and a window shows one question at a
//! time, in the order they came. The time to answer one begins when it is the
//! first: a question that nobody could see must not run out.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use ssh_client_core::Result as CoreResult;
use ssh_client_core::model::KnownHostKey;
use ssh_client_core::ssh::{HostKeyDecision, HostKeyPolicy, PresentedHostKey};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::HostKeyPrompt;

/// How long a question stays on show.
const ANSWER_LIMIT: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Questions {
    waiting: Mutex<HashMap<Uuid, oneshot::Sender<bool>>>,
    /// Whoever has it is on show. It is given out in the order of asking.
    turn: tokio::sync::Mutex<()>,
}

/// A question that has been put. When it is over, however that came about,
/// nobody waits for its answer and `over` says so.
struct Open<'a, Over: Fn(Uuid)> {
    id: Uuid,
    questions: &'a Questions,
    over: Over,
}

impl<Over: Fn(Uuid)> Drop for Open<'_, Over> {
    fn drop(&mut self) {
        self.questions.take(self.id);
        (self.over)(self.id);
    }
}

impl Questions {
    fn take(&self, id: Uuid) -> Option<oneshot::Sender<bool>> {
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        waiting.remove(&id)
    }

    fn answer(&self, id: Uuid, accepted: bool) -> Result<(), String> {
        let sender = self
            .take(id)
            .ok_or_else(|| "host-key prompt expired or was already answered".to_string())?;
        sender
            .send(accepted)
            .map_err(|_| "connection no longer awaits this prompt".to_string())
    }

    fn clear(&self) {
        let mut waiting = self.waiting.lock().unwrap_or_else(PoisonError::into_inner);
        waiting.clear();
    }

    /// Puts a question and waits for the answer. No answer is a no. `show`
    /// says whether there was anybody to put it to.
    async fn ask(
        &self,
        limit: Duration,
        show: impl FnOnce(Uuid) -> bool,
        over: impl Fn(Uuid),
    ) -> bool {
        let id = Uuid::now_v7();
        let (sender, answer) = oneshot::channel();
        self.waiting
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(id, sender);
        let _open = Open {
            id,
            questions: self,
            over,
        };
        if !show(id) {
            return false;
        }
        let ran_out = async {
            let _turn = self.turn.lock().await;
            tokio::time::sleep(limit).await;
        };
        tokio::select! {
            answered = answer => answered.unwrap_or(false),
            () = ran_out => false,
        }
    }
}

pub(crate) struct PromptBroker {
    app: AppHandle,
    questions: Questions,
}

impl PromptBroker {
    pub(crate) fn new(app: AppHandle) -> Self {
        Self {
            app,
            questions: Questions::default(),
        }
    }

    pub(crate) fn respond(&self, prompt_id: Uuid, accepted: bool) -> Result<(), String> {
        self.questions.answer(prompt_id, accepted)
    }

    /// Says no to every question.
    pub(crate) fn clear(&self) {
        self.questions.clear();
    }
}

#[async_trait]
impl HostKeyPolicy for PromptBroker {
    async fn decide(
        &self,
        host_id: Uuid,
        presented: &PresentedHostKey,
        _known: Option<&KnownHostKey>,
    ) -> CoreResult<HostKeyDecision> {
        let show = |id: Uuid| {
            let prompt = HostKeyPrompt {
                prompt_id: id.to_string(),
                host_id: host_id.to_string(),
                algorithm: presented.algorithm.clone(),
                fingerprint: format!("SHA256:{}", presented.fingerprint_sha256),
            };
            self.app.emit("host-key-prompt", prompt).is_ok()
        };
        // A window that still shows it takes it away: it was answered in
        // another one, ran out, or the host did not wait.
        let over = |id: Uuid| {
            let _ = self.app.emit("host-key-prompt-over", id.to_string());
        };
        let accepted = self.questions.ask(ANSWER_LIMIT, show, over).await;
        Ok(if accepted {
            HostKeyDecision::AcceptAndRemember
        } else {
            HostKeyDecision::Reject
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    const LIMIT: Duration = Duration::from_millis(400);

    /// Puts a question on a task of its own and gives its id.
    async fn put(
        questions: &Arc<Questions>,
        ended: &Arc<Mutex<Vec<Uuid>>>,
    ) -> (Uuid, tokio::task::JoinHandle<bool>) {
        let (shown, id) = oneshot::channel();
        let (questions, ended) = (Arc::clone(questions), Arc::clone(ended));
        let task = tokio::spawn(async move {
            let show = |id| shown.send(id).is_ok();
            let over = |id| ended.lock().unwrap().push(id);
            questions.ask(LIMIT, show, over).await
        });
        (id.await.unwrap(), task)
    }

    #[tokio::test]
    async fn the_time_of_a_question_begins_when_it_is_shown() {
        let questions = Arc::new(Questions::default());
        let ended = Arc::default();
        let (first, one) = put(&questions, &ended).await;
        tokio::time::sleep(LIMIT / 4).await;
        let (second, two) = put(&questions, &ended).await;
        let (third, three) = put(&questions, &ended).await;

        assert!(!one.await.unwrap(), "nobody answered the first in time");
        // Longer than the limit after it was put, and shown for half of it.
        tokio::time::sleep(LIMIT / 2).await;
        assert!(!two.is_finished(), "the second ran out unseen");
        questions.answer(second, true).unwrap();
        assert!(two.await.unwrap());
        assert!(questions.answer(first, true).is_err(), "too late");

        // One answer may be for several: that one does not wait for its turn.
        questions.answer(third, true).unwrap();
        assert!(three.await.unwrap());
        assert_eq!(*ended.lock().unwrap(), [first, second, third]);
    }

    #[tokio::test]
    async fn a_question_nobody_waits_for_is_over_and_makes_room() {
        let questions = Arc::new(Questions::default());
        let ended = Arc::default();
        let (first, one) = put(&questions, &ended).await;
        let (second, two) = put(&questions, &ended).await;
        one.abort();
        assert!(one.await.is_err());
        assert_eq!(*ended.lock().unwrap(), [first]);
        assert!(questions.answer(first, true).is_err());

        questions.clear();
        assert!(!two.await.unwrap(), "a lock is a no");
        assert_eq!(*ended.lock().unwrap(), [first, second]);
    }
}
