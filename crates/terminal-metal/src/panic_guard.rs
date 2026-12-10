//! Keeps a panic inside this crate.
//!
//! AppKit calls the view's methods and libdispatch runs the blocks queued for
//! the main thread. A Rust panic cannot unwind through either: it aborts the
//! process or is undefined behaviour, and the process holds every open
//! session. Code entered from those callers therefore runs under
//! [`contained`], so a fault costs one call instead of the app.

use std::any::Any;
use std::cell::Cell;
use std::panic::{AssertUnwindSafe, catch_unwind};

use parking_lot::Mutex;

/// Call sites that have already logged a contained panic.
static REPORTED: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());

/// Runs `f`. If it panics, the panic stops here and `fallback` is returned.
///
/// `what` names the call site. Its first panic is logged as an error; later
/// ones are not, so a fault that repeats on every frame cannot flood the log.
pub fn contained<R>(what: &'static str, fallback: R, f: impl FnOnce() -> R) -> R {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(value) => value,
        Err(payload) => {
            // Neither the log call nor the payload's destructor may start a
            // second unwind from here.
            if let Err(second) = catch_unwind(AssertUnwindSafe(move || report(what, payload))) {
                std::mem::forget(second);
            }
            fallback
        }
    }
}

fn report(what: &'static str, payload: Box<dyn Any + Send>) {
    let message = if let Some(text) = payload.downcast_ref::<&'static str>() {
        (*text).to_string()
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else {
        "a panic that carried no message".to_string()
    };
    drop(payload);
    let first = {
        let mut reported = REPORTED.lock();
        if reported.contains(&what) {
            false
        } else {
            reported.push(what);
            true
        }
    };
    if first {
        tracing::error!(
            what,
            %message,
            "contained a panic; later panics at this call site are not logged"
        );
    }
}

/// Failed frames in a row after which a view stops drawing.
pub const MAX_CONSECUTIVE_RENDER_FAULTS: u32 = 3;

/// What became of one frame handed to [`RenderFaultGate::run`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameOutcome {
    /// The frame ran to the end.
    Drawn,
    /// The frame panicked; the view keeps trying.
    Faulted,
    /// The frame panicked and it was the last one the view will try. Returned
    /// once, so the caller can report it once.
    Tripped,
    /// The view has stopped drawing; the frame was not attempted.
    Suspended,
}

/// Stops a view from drawing once its renderer has failed several frames in a
/// row, instead of panicking again on every output chunk and cursor blink.
#[derive(Debug, Default)]
pub struct RenderFaultGate {
    consecutive: Cell<u32>,
    /// Frames left to fail on purpose; see [`RenderFaultGate::fail_next`].
    #[cfg(debug_assertions)]
    forced: Cell<u32>,
}

impl RenderFaultGate {
    pub const fn new() -> Self {
        Self {
            consecutive: Cell::new(0),
            #[cfg(debug_assertions)]
            forced: Cell::new(0),
        }
    }

    /// Runs one frame under [`contained`] and keeps count of the failures.
    pub fn run(&self, what: &'static str, frame: impl FnOnce()) -> FrameOutcome {
        if self.is_suspended() {
            return FrameOutcome::Suspended;
        }
        let drawn = contained(what, false, || {
            #[cfg(debug_assertions)]
            self.fail_if_asked();
            frame();
            true
        });
        if drawn {
            self.consecutive.set(0);
            return FrameOutcome::Drawn;
        }
        let failures = self.consecutive.get() + 1;
        self.consecutive.set(failures);
        if failures >= MAX_CONSECUTIVE_RENDER_FAULTS {
            FrameOutcome::Tripped
        } else {
            FrameOutcome::Faulted
        }
    }

    /// True once the view has stopped drawing.
    pub fn is_suspended(&self) -> bool {
        self.consecutive.get() >= MAX_CONSECUTIVE_RENDER_FAULTS
    }

    /// Lets the view try again. Called when what it draws into has changed
    /// (pane size, backing scale, font), since the fault may have depended on
    /// the old geometry.
    pub fn rearm(&self) {
        self.consecutive.set(0);
    }
}

/// No renderer fault is left to make a frame fail, so this is how a test
/// drives what a view does about failed frames. Debug builds only: the app
/// that ships has no such switch.
#[cfg(debug_assertions)]
impl RenderFaultGate {
    /// Makes the next `frames` frames that are attempted panic before they
    /// draw. A view that has stopped drawing attempts none, so it uses none
    /// up.
    pub fn fail_next(&self, frames: u32) {
        self.forced.set(frames);
    }

    fn fail_if_asked(&self) {
        let left = self.forced.get();
        if left > 0 {
            self.forced.set(left - 1);
            panic!("a frame was made to fail");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Counts the error events logged while it is the thread's subscriber.
    struct CountErrors(Arc<AtomicUsize>);

    impl tracing::Subscriber for CountErrors {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            if *event.metadata().level() == tracing::Level::ERROR {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    #[test]
    fn the_value_comes_back_when_nothing_panics() {
        assert_eq!(contained("test: no panic", 0, || 7), 7);
    }

    #[test]
    fn a_panic_stops_here_and_becomes_the_fallback() {
        let after = contained("test: fallback", "fallback", || {
            if std::hint::black_box(true) {
                panic!("on purpose");
            }
            "value"
        });
        assert_eq!(after, "fallback");
        // Payloads that are not text are contained as well.
        let after = contained("test: fallback payload", 1, || {
            std::panic::panic_any(42u8);
        });
        assert_eq!(after, 1);
    }

    #[test]
    fn only_the_first_panic_of_a_call_site_is_logged() {
        let errors = Arc::new(AtomicUsize::new(0));
        tracing::subscriber::with_default(CountErrors(Arc::clone(&errors)), || {
            // The log call site caches whether anyone listens, and a test on
            // another thread (where nobody does) may have filled that cache.
            // Reach the site once, then recompute the cache from this thread.
            contained("test: logged once, warm-up", (), || panic!("on purpose"));
            tracing::callsite::rebuild_interest_cache();
            errors.store(0, Ordering::SeqCst);

            for _ in 0..5 {
                contained("test: logged once, site a", (), || panic!("on purpose"));
            }
            assert_eq!(errors.load(Ordering::SeqCst), 1);
            contained("test: logged once, site b", (), || panic!("on purpose"));
            assert_eq!(errors.load(Ordering::SeqCst), 2);
            contained("test: logged once, site b", (), || ());
            assert_eq!(errors.load(Ordering::SeqCst), 2);
        });
    }

    #[test]
    fn three_failed_frames_in_a_row_stop_the_view() {
        let gate = RenderFaultGate::new();
        let attempts = Cell::new(0);
        let fail = || {
            attempts.set(attempts.get() + 1);
            panic!("on purpose");
        };
        assert_eq!(gate.run("test: gate trips", fail), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: gate trips", fail), FrameOutcome::Faulted);
        assert!(!gate.is_suspended());
        assert_eq!(gate.run("test: gate trips", fail), FrameOutcome::Tripped);
        assert!(gate.is_suspended());
        // Later frames are not attempted, and the trip is reported once.
        assert_eq!(gate.run("test: gate trips", fail), FrameOutcome::Suspended);
        assert_eq!(gate.run("test: gate trips", || ()), FrameOutcome::Suspended);
        assert_eq!(attempts.get(), 3);
    }

    #[test]
    fn a_good_frame_between_failures_starts_the_count_again() {
        let gate = RenderFaultGate::new();
        for _ in 0..10 {
            assert_eq!(
                gate.run("test: gate resets", || panic!("on purpose")),
                FrameOutcome::Faulted
            );
            assert_eq!(
                gate.run("test: gate resets", || panic!("on purpose")),
                FrameOutcome::Faulted
            );
            assert_eq!(gate.run("test: gate resets", || ()), FrameOutcome::Drawn);
        }
        assert!(!gate.is_suspended());
    }

    #[test]
    fn rearming_lets_a_stopped_view_draw_again() {
        let gate = RenderFaultGate::new();
        for _ in 0..3 {
            gate.run("test: gate rearms", || panic!("on purpose"));
        }
        assert!(gate.is_suspended());
        gate.rearm();
        assert_eq!(gate.run("test: gate rearms", || ()), FrameOutcome::Drawn);
        assert_eq!(
            gate.run("test: gate rearms", || panic!("on purpose")),
            FrameOutcome::Faulted
        );
    }

    #[cfg(debug_assertions)]
    #[test]
    fn frames_made_to_fail_count_like_any_failed_frame() {
        let gate = RenderFaultGate::new();
        let drawn = Cell::new(0);
        let frame = || drawn.set(drawn.get() + 1);

        // One per attempted frame, and the frame itself does not run.
        gate.fail_next(2);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Drawn);
        assert_eq!(drawn.get(), 1);

        // A stopped view attempts nothing, so it uses none up: the two that
        // are left are still there when it tries again.
        gate.fail_next(5);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Tripped);
        assert_eq!(
            gate.run("test: made to fail", frame),
            FrameOutcome::Suspended
        );
        gate.rearm();
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Faulted);
        assert_eq!(gate.run("test: made to fail", frame), FrameOutcome::Drawn);
        assert_eq!(drawn.get(), 2);
    }
}
