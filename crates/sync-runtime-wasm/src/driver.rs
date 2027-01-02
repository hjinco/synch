//! Drive Rust timers and publish scheduling notifications to the host.
use crate::{
    connection::{Io, start},
    session::Run,
};
use sync_runtime::driver::{
    self, Clock, Control,
    status::{Mode, Notice},
};
use sync_runtime::session::RulesHost as _;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method,js_name=intervalMs)]
    fn interval_ms(this: &Io) -> f64;
    #[wasm_bindgen(method)]
    fn defer(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, repeat: bool, delay: f64, fire: JsValue) -> js_sys::Function;

}

impl Clock for Run {
    fn schedule(&self, tick: driver::Tick) -> driver::CancelTimer {
        let session = self.session.clone();
        let repeat = tick.repeats();
        let delay = tick.delay();
        let fire = Closure::<dyn Fn()>::new(move || {
            let Some(run) = session.upgrade().and_then(|s| s.borrow().clone()) else {
                return;
            };
            let tick = tick.clone();
            drop(start(async move {
                run.engine.tick(&run, tick).await?;
                Ok(JsValue::UNDEFINED)
            }));
        });
        let cancel = self.io.timer(repeat, delay, fire.into_js_value());
        Box::new(move || {
            if let Err(error) = cancel.call0(&JsValue::UNDEFINED) {
                wasm_bindgen::throw_val(error)
            }
        })
    }
}
impl Control for Run {
    type Error = JsValue;
    fn local_queued(&self) -> Result<(), JsValue> {
        self.app.signal(self.app.local_queued())?;
        if self.engine.pending_periodic_change(self) {
            self.app.signal(self.app.pending_change())?;
        }
        Ok(())
    }
    fn interval_ms(&self) -> f64 {
        self.io.interval_ms()
    }
    fn defer(&self) -> bool {
        self.io.defer()
    }
    fn scheduled(&self, deferred: bool) -> Result<(), JsValue> {
        self.publish(Notice::WorkScheduled {
            mode: if deferred {
                Mode::Deferred
            } else {
                Mode::Immediate
            },
        })
    }
    fn idle(&self) -> Result<(), JsValue> {
        self.app.status(if self.engine.snapshots_pending() {
            "pending"
        } else {
            "up_to_date"
        })
    }
    fn polling(&self) -> bool {
        // Ordinary creates can miss their watcher too. The poll uses a
        // metadata-only fast path between full vault listings.
        true
    }
    fn needs_fresh_listing(&self) -> bool {
        // A manual request can share the active listing unless the vault
        // includes sources that rely on polling for ordinary edits.
        self.current_rules()
            .map_or(true, |r| r.rules.needs_polling())
    }
    fn ready_to_poll(&self) -> bool {
        self.app.active_vault() && self.engine.store().is_some()
    }

    fn changed(&self) {
        if let Err(error) = self.notify_local() {
            self.scan_error(error);
        }
    }
    fn scan_error(&self, error: JsValue) {
        let _ = self.app.error(&error, "hidden_folder_scan");
    }
    fn retry(&self, retry: driver::Retry) -> Result<(), JsValue> {
        self.publish(Notice::RetryScheduled(retry))
    }
}
