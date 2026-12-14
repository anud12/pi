//! UI intent protocol mirror of ../protocol/protocol.ts.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TranscriptEntry {
    pub id: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub collapsed: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "t")]
pub enum Intent {
    #[serde(rename = "hello")]
    Hello { version: u32 },
    #[serde(rename = "append")]
    Append { entry: TranscriptEntry },
    #[serde(rename = "replace")]
    Replace { id: String, text: String },
    #[serde(rename = "clear")]
    Clear,
    #[serde(rename = "set_status")]
    SetStatus { text: String, kind: String },
    #[serde(rename = "set_widget")]
    SetWidget { id: String, lines: Vec<String> },
    #[serde(rename = "remove_widget")]
    RemoveWidget { id: String },
    #[serde(rename = "dialog")]
    Dialog {
        id: String,
        kind: String,
        title: String,
        #[serde(default)]
        options: Vec<String>,
        #[serde(default)]
        default_value: String,
    },
    #[serde(rename = "close_dialog")]
    CloseDialog { id: String },
    #[serde(rename = "theme")]
    Theme { colors: HashMap<String, String> },
    #[serde(rename = "custom_open")]
    CustomOpen { id: String, title: String },
    #[serde(rename = "custom_lines")]
    CustomLines { id: String, lines: Vec<String> },
    #[serde(rename = "custom_close")]
    CustomClose { id: String },
    #[serde(rename = "set_header")]
    SetHeader { lines: Vec<String> },
    #[serde(rename = "set_footer")]
    SetFooter { lines: Vec<String> },
    #[serde(rename = "set_editor")]
    SetEditor { lines: Vec<String> },
    #[serde(rename = "clear_editor")]
    ClearEditor,
    #[serde(rename = "inject_key")]
    InjectKey { key: String },
}

#[derive(Serialize, Clone, Debug)]
#[serde(tag = "t")]
pub enum Event {
    #[serde(rename = "ready")]
    Ready,
    #[serde(rename = "dialog_result")]
    DialogResult {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        index: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cancelled: Option<bool>,
    },
    #[serde(rename = "action")]
    Action { action: String },
    #[serde(rename = "editor_submit")]
    EditorSubmit { text: String },
    #[serde(rename = "custom_key")]
    CustomKey { id: String, key: String },
    #[serde(rename = "custom_resize")]
    CustomResize { id: String, width: usize },
    #[serde(rename = "editor_key")]
    EditorKey { key: String },
}

impl Event {
    pub fn encode(&self) -> String {
        let mut s = serde_json::to_string(self).unwrap();
        s.push('\n');
        s
    }
}