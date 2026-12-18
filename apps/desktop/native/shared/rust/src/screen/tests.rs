use super::*;

fn reply(request: &Value) -> Result<Value, u32> {
    process(&serde_json::to_vec(request).unwrap())
        .map(|bytes| serde_json::from_slice(&bytes).unwrap())
}

/// Every helper's suite runs the same cases through the C ABI.
#[test]
fn shared_screen_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../context/screen-cases.json")).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(
        cases.iter().any(|case| case["refused"] == true)
            && cases.iter().any(|case| case["expected"]["hidden"] == true)
    );
    for case in cases {
        let result = reply(&case["request"]);
        if std::env::var_os("SCREEN_CASES_PRINT").is_some() {
            println!(
                "{} => {}",
                case["name"],
                result
                    .as_ref()
                    .map(Value::to_string)
                    .unwrap_or_else(|status| format!("refused {status}"))
            );
            continue;
        }
        if case["refused"] == true {
            assert_eq!(result, Err(1), "{}", case["name"]);
        } else {
            assert_eq!(result.unwrap(), case["expected"], "{}", case["name"]);
        }
    }
}

/// More text than a read sends is cut, and the summary says the read stopped at its text budget.
#[test]
fn a_read_cut_at_its_text_budget_says_so() {
    let block = "word ".repeat(120_000);
    let request = json!({"appName": "A", "exclusions": {"excludedAppIDs": [], "excludedHosts": []}, "nodes": 2, "milliseconds": 1,
        "blocks": [{"kind": "text", "text": block}, {"kind": "text", "text": block}], "caret": ["", "", ""], "selectionUnavailable": false});
    let result = reply(&request).unwrap();
    assert!(
        result["summary"]
            .as_str()
            .unwrap()
            .ends_with(", stopped: text budget")
    );
    assert!(
        result["logDescription"]
            .as_str()
            .unwrap()
            .contains(", stopped: text budget\n")
    );
    let mut stopped = request;
    stopped["stopped"] = json!("time budget");
    assert!(
        reply(&stopped).unwrap()["summary"]
            .as_str()
            .unwrap()
            .ends_with(", stopped: time budget")
    );
}

/// A read the helper cut short says where, in UTF-16 offsets into `renderedText`, so the app keeps
/// its filter's look-ahead from that edge (ADR-DESK-008).
fn cut_read(blocks: Value, caret: Value, stopped: Value) -> Value {
    reply(&json!({"appName": "A", "exclusions": {"excludedAppIDs": [], "excludedHosts": []}, "nodes": 2, "milliseconds": 1,
        "stopped": stopped, "blocks": blocks, "caret": caret, "selectionUnavailable": false}))
    .unwrap()
}
fn units(text: &Value) -> usize {
    text.as_str().unwrap().encode_utf16().count()
}

#[test]
fn the_window_budget_reports_its_cut() {
    let block = "word ".repeat(120_000);
    let cut = cut_read(
        json!([{"kind": "text", "text": block}, {"kind": "text", "text": block}]),
        json!(["", "", ""]),
        Value::Null,
    );
    let end = units(&cut["renderedText"]);
    assert!(end < 2 * block.len());
    assert_eq!(
        cut["cuts"],
        json!([{"at": end, "side": "end", "kind": "window"}])
    );
    assert!(cut.get("caretCuts").is_none());
    // A walk that stopped before the window's end: the last block read ends at a cut.
    for stop in ["text budget", "node budget", "asked"] {
        let cut = cut_read(
            json!([{"kind": "heading", "text": "Ünïcode"}, {"kind": "text", "text": "Beta"}]),
            json!(["", "", ""]),
            json!(stop),
        );
        assert_eq!(
            cut["cuts"],
            json!([{"at": units(&cut["renderedText"]), "side": "end", "kind": "window"}]),
            "{stop}"
        );
    }
    let whole = cut_read(
        json!([{"kind": "text", "text": "Alpha"}, {"kind": "text", "text": "Beta"}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert!(whole.get("cuts").is_none() && whole.get("caretCuts").is_none());
}

#[test]
fn a_field_read_by_the_part_it_shows_reports_both_cuts() {
    let cut = cut_read(
        json!([{"kind": "text", "text": "Før"}, {"kind": "field", "text": "shown", "source": ["note: before ", "shown", " after"]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(cut["renderedText"], "Før\n> shown");
    assert_eq!(
        cut["cuts"],
        json!([{"at": 6, "side": "start", "kind": "field"}, {"at": 11, "side": "end", "kind": "field"}])
    );
    // Only the side with text beyond the part shown is cut.
    let start = cut_read(
        json!([{"kind": "field", "text": "shown", "source": ["", "shown", " after"]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(
        start["cuts"],
        json!([{"at": 7, "side": "end", "kind": "field"}])
    );
    // A field shown inside a row: the cuts fall inside the row, on both sides of its text left out
    // before the part shown (the cell before it ends there too).
    let row = cut_read(
        json!([{"kind": "row", "text": "Name | shown", "runs": [["Name | ", true], ["before ", false], ["shown", true], [" after", false]]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(row["renderedText"], "| Name | shown");
    assert_eq!(
        row["cuts"],
        json!([
            {"at": 9, "side": "end", "kind": "field"},
            {"at": 9, "side": "start", "kind": "field"},
            {"at": 14, "side": "end", "kind": "field"}
        ])
    );
    let whole = cut_read(
        json!([{"kind": "field", "text": "shown", "source": ["", "shown", ""]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert!(whole.get("cuts").is_none());
}

#[test]
fn the_caret_side_cap_reports_its_cuts() {
    let long = "word ".repeat(1_000);
    let cut = cut_read(
        json!([{"kind": "text", "text": "Above"}, {"kind": "caret", "text": "\u{2038}"}]),
        json!([long, "", "end"]),
        Value::Null,
    );
    assert_eq!(cut["caretCuts"], json!({"before": true, "after": false}));
    assert_eq!(
        cut["cuts"],
        json!([{"at": "Above\n» ".encode_utf16().count(), "side": "start", "kind": "caretSide"}])
    );
    let after = cut_read(
        json!([{"kind": "caret", "text": "\u{2038}"}]),
        json!(["start", "", long]),
        Value::Null,
    );
    assert_eq!(after["caretCuts"], json!({"before": false, "after": true}));
    assert_eq!(
        after["cuts"],
        json!([{"at": units(&after["renderedText"]), "side": "end", "kind": "caretSide"}])
    );
    let whole = cut_read(
        json!([{"kind": "caret", "text": "\u{2038}"}]),
        json!(["start", "", "end"]),
        Value::Null,
    );
    assert!(whole.get("cuts").is_none() && whole.get("caretCuts").is_none());
}
