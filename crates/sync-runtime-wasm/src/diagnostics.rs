//! Diagnostic records for JavaScript hosts. Records keep their detail order,
//! so details cross as ordered entries instead of JSON maps.

use js_sys::{Array, Error, Object, Reflect};
use sync_runtime::diagnostics::{self, Detail, ErrorParts, Level, Record};
use wasm_bindgen::{JsCast, prelude::*};

fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

fn to_js(record: &Record) -> Result<JsValue, JsValue> {
    let details = Object::new();
    for (key, value) in &record.details {
        let value = match value {
            Detail::Text(text) => JsValue::from(text.as_str()),
            Detail::Number(n) => JsValue::from(*n),
            Detail::Flag(flag) => JsValue::from(*flag),
        };
        Reflect::set(&details, &key.into(), &value)?;
    }
    let row = Object::new();
    Reflect::set(&row, &"timestamp".into(), &record.timestamp.as_str().into())?;
    Reflect::set(&row, &"level".into(), &record.level.name().into())?;
    Reflect::set(&row, &"event".into(), &record.event.as_str().into())?;
    Reflect::set(&row, &"details".into(), &details)?;
    Ok(row.into())
}

fn from_js(row: &JsValue) -> Result<Record, JsValue> {
    let text = |key: &str| -> Result<String, JsValue> {
        get(row, key)?
            .as_string()
            .ok_or_else(|| Error::new("Invalid diagnostic record").into())
    };
    let level =
        Level::parse(&text("level")?).ok_or_else(|| Error::new("Invalid diagnostic level"))?;
    let mut details = Vec::new();
    let entries = Object::entries(&get(row, "details")?.dyn_into::<Object>()?);
    for entry in entries.iter() {
        let pair = Array::from(&entry);
        let key = pair.get(0).as_string().unwrap_or_default();
        let value = pair.get(1);
        let value = if let Some(text) = value.as_string() {
            Detail::Text(text)
        } else if let Some(n) = value.as_f64() {
            Detail::Number(n)
        } else {
            Detail::Flag(value.is_truthy())
        };
        details.push((key, value));
    }
    Ok(Record {
        timestamp: text("timestamp")?,
        level,
        event: text("event")?,
        details,
    })
}

#[wasm_bindgen(js_name = formatDiagnosticEvent, unchecked_return_type = "import('./diagnostics/types').SyncDiagnosticRecord")]
pub fn format_event(
    #[wasm_bindgen(unchecked_param_type = "import('./diagnostics/types').SyncDiagnosticEvent")]
    event: JsValue,
    timestamp: &str,
) -> Result<JsValue, JsValue> {
    let event: serde_json::Value = crate::local::decode(event)?;
    let record = diagnostics::event(&event, timestamp)
        .ok_or_else(|| Error::new("Unknown diagnostic event"))?;
    to_js(&record)
}

#[wasm_bindgen(js_name = formatDiagnosticError, unchecked_return_type = "import('./diagnostics/types').SyncDiagnosticRecord")]
#[allow(clippy::too_many_arguments)]
pub fn format_error(
    phase: &str,
    classification: Option<String>,
    name: &str,
    code: &str,
    status: Option<f64>,
    message: &str,
    timestamp: &str,
) -> Result<JsValue, JsValue> {
    let parts = ErrorParts {
        name,
        code,
        status,
        message,
    };
    to_js(&diagnostics::error(
        phase,
        classification.as_deref(),
        parts,
        timestamp,
    ))
}

#[wasm_bindgen(js_name = formatDiagnosticText)]
pub fn format_text(
    version: &str,
    #[wasm_bindgen(
        unchecked_param_type = "readonly import('./diagnostics/types').SyncDiagnosticRecord[]"
    )]
    records: Array,
) -> Result<String, JsValue> {
    let records = records
        .iter()
        .map(|row| from_js(&row))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(diagnostics::text(version, &records))
}

#[wasm_bindgen(js_name = syncPercent)]
pub fn sync_percent(completed: f64, total: f64, known: bool) -> Option<f64> {
    diagnostics::activity::percent(completed, total, known)
}

#[wasm_bindgen]
#[derive(Default)]
pub struct Activities(diagnostics::activity::Activities<JsValue>);

#[wasm_bindgen]
impl Activities {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn begin(&mut self, remote: bool) -> u32 {
        self.0.begin(remote)
    }
    #[wasm_bindgen(getter)]
    pub fn idle(&self) -> bool {
        self.0.idle()
    }
    pub fn report(
        &mut self,
        id: u32,
        #[wasm_bindgen(
            unchecked_param_type = "import('./diagnostics/types').SyncOperationProgress"
        )]
        progress: JsValue,
    ) -> bool {
        self.0.report(id, progress)
    }
    #[wasm_bindgen(
        unchecked_return_type = "import('./diagnostics/types').SyncOperationProgress | undefined"
    )]
    pub fn finish(&mut self, id: u32) -> JsValue {
        self.0.finish(id).cloned().unwrap_or(JsValue::UNDEFINED)
    }
}
