//! The native handle and push callback of a platform `Receiver` (mac/win) as
//! one state. The callback exists only next to a live handle, so "destroyed
//! but still holding a callback" cannot be expressed.
//!
//! Generic over the native handle `H` and the callback `C`; the FFI calls are
//! passed in as closures, so the teardown order is tested without FFI.
//! `receiver_phase.rs` drives this through `PushSource` (`&mut self`), so
//! `destroy` stays idempotent instead of consuming the receiver.

pub enum ReceiverSlot<H, C> {
    /// Boxed so the C side gets a thin, stable pointer. Freed only after the
    /// C side has been told to stop calling it.
    Live {
        handle: H,
        callback: Option<Box<C>>,
    },
    Destroyed,
}

impl<H: Copy, C> ReceiverSlot<H, C> {
    pub fn live(handle: H) -> Self {
        Self::Live {
            handle,
            callback: None,
        }
    }

    /// The native handle while live.
    pub fn handle(&self) -> Option<H> {
        match self {
            Self::Live { handle, .. } => Some(*handle),
            Self::Destroyed => None,
        }
    }

    /// Release the native handle, then free the callback. `release` must not
    /// return while a callback call can be running or start. No-op once
    /// destroyed.
    pub fn destroy(&mut self, release: impl FnOnce(H)) {
        match std::mem::replace(self, Self::Destroyed) {
            Self::Live { handle, callback } => {
                release(handle);
                drop(callback);
            }
            Self::Destroyed => {}
        }
    }

    /// Hand `next` to the native side, then free the previous callback.
    /// `install` must not return while the previous callback can be running.
    /// After `destroy`, `next` is dropped without calling `install`.
    pub fn set_callback(&mut self, next: Option<C>, install: impl FnOnce(H, Option<&C>)) {
        match self {
            Self::Live { handle, callback } => {
                let next = next.map(Box::new);
                install(*handle, next.as_deref());
                *callback = next;
            }
            Self::Destroyed => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::rc::Rc;

    type Log = Rc<RefCell<Vec<String>>>;

    /// A callback that records when it is freed.
    struct Callback {
        name: &'static str,
        log: Log,
    }

    impl Drop for Callback {
        fn drop(&mut self) {
            self.log.borrow_mut().push(format!("drop {}", self.name));
        }
    }

    fn callback(name: &'static str, log: &Log) -> Callback {
        Callback {
            name,
            log: Rc::clone(log),
        }
    }

    fn install(log: &Log) -> impl FnOnce(u32, Option<&Callback>) + '_ {
        move |handle, next| {
            let name = next.map_or("none", |c| c.name);
            log.borrow_mut().push(format!("install {handle} {name}"));
        }
    }

    fn release(log: &Log) -> impl FnOnce(u32) + '_ {
        move |handle| log.borrow_mut().push(format!("release {handle}"))
    }

    fn entries(log: &Log) -> Vec<String> {
        log.borrow().clone()
    }

    #[test]
    fn live_exposes_its_handle() {
        let slot: ReceiverSlot<u32, Callback> = ReceiverSlot::live(7);
        assert_eq!(slot.handle(), Some(7));
    }

    #[test]
    fn destroy_releases_the_handle_before_freeing_the_callback() {
        let log = Log::default();
        let mut slot = ReceiverSlot::live(7);
        slot.set_callback(Some(callback("a", &log)), install(&log));
        slot.destroy(release(&log));
        assert_eq!(entries(&log), ["install 7 a", "release 7", "drop a"]);
        assert_eq!(slot.handle(), None);
    }

    #[test]
    fn destroy_without_a_callback_only_releases() {
        let log = Log::default();
        let mut slot: ReceiverSlot<u32, Callback> = ReceiverSlot::live(7);
        slot.destroy(release(&log));
        assert_eq!(entries(&log), ["release 7"]);
    }

    #[test]
    fn destroy_twice_releases_once() {
        let log = Log::default();
        let mut slot: ReceiverSlot<u32, Callback> = ReceiverSlot::live(7);
        slot.destroy(release(&log));
        slot.destroy(release(&log));
        assert_eq!(entries(&log), ["release 7"]);
    }

    #[test]
    fn replacing_installs_the_new_callback_before_freeing_the_old() {
        let log = Log::default();
        let mut slot = ReceiverSlot::live(7);
        slot.set_callback(Some(callback("a", &log)), install(&log));
        slot.set_callback(Some(callback("b", &log)), install(&log));
        assert_eq!(entries(&log), ["install 7 a", "install 7 b", "drop a"]);
    }

    #[test]
    fn clearing_uninstalls_before_freeing_the_callback() {
        let log = Log::default();
        let mut slot = ReceiverSlot::live(7);
        slot.set_callback(Some(callback("a", &log)), install(&log));
        slot.set_callback(None, install(&log));
        assert_eq!(entries(&log), ["install 7 a", "install 7 none", "drop a"]);
        slot.destroy(release(&log));
        assert_eq!(
            entries(&log),
            ["install 7 a", "install 7 none", "drop a", "release 7"]
        );
    }

    #[test]
    fn set_callback_after_destroy_drops_it_without_installing() {
        let log = Log::default();
        let mut slot = ReceiverSlot::live(7);
        slot.destroy(release(&log));
        slot.set_callback(Some(callback("late", &log)), install(&log));
        assert_eq!(entries(&log), ["release 7", "drop late"]);
        assert_eq!(slot.handle(), None);
    }
}
