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

fn cut_list(read: &Value) -> Vec<(u64, String, String)> {
    read.get("cuts")
        .and_then(Value::as_array)
        .map_or(Vec::new(), |cuts| {
            cuts.iter()
                .map(|cut| {
                    (
                        cut["at"].as_u64().unwrap(),
                        cut["side"].as_str().unwrap().to_owned(),
                        cut["kind"].as_str().unwrap().to_owned(),
                    )
                })
                .collect()
        })
}
fn cut(at: usize, side: &str, kind: &str) -> (u64, String, String) {
    (at as u64, side.to_owned(), kind.to_owned())
}

/// A block the budget takes whole, and one it cuts part-way: the blocks kept beside them are cut
/// where the text went, once each.
#[test]
fn the_window_budget_cuts_the_blocks_kept_beside_what_it_took() {
    let long = "word ".repeat(crate::context::SCREEN_BYTES / 5 + 10);
    // Where the caret block's line starts, and the caret's text after its "» ", in UTF-16 units.
    let caret_line = |rendered: &str| {
        let line = rendered[..rendered.rfind('\n').unwrap() + 1]
            .encode_utf16()
            .count();
        (line, line + 2)
    };
    let read = cut_read(
        json!([{"kind": "text", "text": long}, {"kind": "text", "text": "Gone"}, {"kind": "caret", "text": "\u{2038}"}, {"kind": "text", "text": "Tail"}]),
        json!(["x", "", ""]),
        Value::Null,
    );
    let rendered = read["renderedText"].as_str().unwrap();
    assert!(rendered.ends_with("» x‸") && !rendered.contains("Gone") && !rendered.contains("Tail"));
    let (line, caret) = caret_line(rendered);
    assert_eq!(
        cut_list(&read),
        vec![
            cut(line - 1, "end", "window"),
            cut(caret, "start", "window"),
            cut(units(&read["renderedText"]), "end", "window")
        ]
    );
    // A block cut part-way with the caret block right after it: the caret block starts at the cut.
    let read = cut_read(
        json!([{"kind": "text", "text": long}, {"kind": "caret", "text": "\u{2038}"}]),
        json!(["x", "", ""]),
        Value::Null,
    );
    let (line, caret) = caret_line(read["renderedText"].as_str().unwrap());
    assert_eq!(
        cut_list(&read),
        vec![
            cut(line - 1, "end", "window"),
            cut(caret, "start", "window")
        ]
    );
}

/// A field cut the budget leaves out goes with the text it falls in: the read is not refused.
#[test]
fn a_field_cut_past_the_window_budget_goes_with_its_text() {
    let long = "word ".repeat((crate::context::SCREEN_BYTES - 300) / 5);
    let shown = "more ".repeat(120);
    let read = cut_read(
        json!([{"kind": "text", "text": long}, {"kind": "field", "text": shown, "source": ["note ", shown, " after"]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    let rendered = read["renderedText"].as_str().unwrap();
    assert!(rendered.contains("> more") && rendered.len() < long.len() + 600);
    // The field's start cut stays beside the window's; its end cut went with the text after it.
    let field = rendered[..rendered.find("> more").unwrap()]
        .encode_utf16()
        .count()
        + 2;
    assert_eq!(
        cut_list(&read),
        vec![
            cut(field, "start", "field"),
            cut(units(&read["renderedText"]), "end", "window")
        ]
    );
}

/// A field's shown part with blanks at its edges beside its hidden text: the cuts fall at the
/// edges of the text shown.
#[test]
fn a_field_cut_beside_blanks_falls_at_the_text_shown() {
    let read = cut_read(
        json!([{"kind": "field", "text": "  shown  ", "source": ["before ", "  shown  ", " after"]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "> shown");
    assert_eq!(
        cut_list(&read),
        vec![cut(2, "start", "field"), cut(7, "end", "field")]
    );
    // Hidden text that is only blanks cuts nothing.
    let blank = cut_read(
        json!([{"kind": "field", "text": "shown", "source": ["   ", "shown", "\n "]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert!(blank.get("cuts").is_none());
}

/// Each line of a field or the caret's text is prefixed: a cut after a line break counts them.
#[test]
fn a_cut_after_a_line_break_counts_each_line_prefix() {
    let read = cut_read(
        json!([{"kind": "field", "text": "line one\nline two", "source": ["before ", "line one\nline two", " after"]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "> line one\n> line two");
    assert_eq!(
        cut_list(&read),
        vec![cut(2, "start", "field"), cut(21, "end", "field")]
    );
    let after = format!("line\n{}", "ab".repeat(1_001));
    let read = cut_read(
        json!([{"kind": "caret", "text": "\u{2038}"}]),
        json!(["x", "", after]),
        Value::Null,
    );
    assert_eq!(read["caretCuts"], json!({"before": false, "after": true}));
    assert_eq!(
        cut_list(&read),
        vec![cut(units(&read["renderedText"]), "end", "caretSide")]
    );
}

/// A cut at the end of a heading or a link lands inside what the render puts around it.
#[test]
fn a_cut_in_a_heading_or_a_link_lands_inside_its_markup() {
    let heading = cut_read(
        json!([{"kind": "text", "text": "Alpha"}, {"kind": "heading", "text": "Ünïcode"}]),
        json!(["", "", ""]),
        json!("asked"),
    );
    assert_eq!(heading["renderedText"], "Alpha\n## Ünïcode");
    assert_eq!(cut_list(&heading), vec![cut(16, "end", "window")]);
    let link = cut_read(
        json!([{"kind": "text", "text": "Alpha"}, {"kind": "link", "text": "Beta"}]),
        json!(["", "", ""]),
        json!("asked"),
    );
    let rendered = link["renderedText"].as_str().unwrap();
    assert!(rendered.ends_with("[Beta]"));
    assert_eq!(
        cut_list(&link),
        vec![cut(rendered.len() - 1, "end", "window")]
    );
}

/// In a row, hidden text that is not blank cuts the shown text either side of it once; blanks
/// between two shown pieces cut nothing.
#[test]
fn a_row_is_cut_only_beside_hidden_text_that_is_not_blank() {
    let read = cut_read(
        json!([{"kind": "row", "text": "ABC", "runs": [["A", true], ["hid", false], ["B", true], ["  ", false], ["C", true]]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "| ABC");
    assert_eq!(
        cut_list(&read),
        vec![cut(3, "end", "field"), cut(3, "start", "field")]
    );
    // Hidden text before any shown text cuts only where the shown text starts.
    let read = cut_read(
        json!([{"kind": "row", "text": "A", "runs": [["lead", false], ["A", true]]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(cut_list(&read), vec![cut(2, "start", "field")]);
    // Blanks the row's text starts with are not drawn: a cut after them moves back with the text.
    let read = cut_read(
        json!([{"kind": "row", "text": "  AB", "runs": [["  A", true], ["hid", false], ["B", true]]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "| AB");
    assert_eq!(
        cut_list(&read),
        vec![cut(3, "end", "field"), cut(3, "start", "field")]
    );
}

/// A field cut inside what the redaction took falls after its marker; one at its edge, before.
#[test]
fn a_field_cut_inside_a_redacted_value_falls_after_its_marker() {
    let read = cut_read(
        json!([{"kind": "field", "text": "c9pass rest", "source": ["password: Syntheti", "c9pass rest", ""]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    let rendered = read["renderedText"].as_str().unwrap();
    assert_eq!(rendered, "> [redacted] rest");
    assert_eq!(
        cut_list(&read),
        vec![cut("> [redacted]".len(), "start", "field")]
    );
    // A value the redaction takes from the cut on: the cut falls before its marker.
    let read = cut_read(
        json!([{"kind": "field", "text": "Synthetic9pass rest", "source": ["password: ", "Synthetic9pass rest", ""]}]),
        json!(["", "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "> [redacted] rest");
    assert_eq!(cut_list(&read), vec![cut(2, "start", "field")]);
}

/// Cuts of several kinds on one block come out in order, one per place and side.
#[test]
fn cuts_of_several_kinds_on_one_block_come_out_once_each_in_order() {
    let read = cut_read(
        json!([{"kind": "text", "text": "Alpha"}, {"kind": "caret", "text": "\u{2038}"}]),
        json!(["x", "", "ab".repeat(1_001)]),
        json!("asked"),
    );
    assert_eq!(read["caretCuts"], json!({"before": false, "after": true}));
    assert_eq!(
        cut_list(&read),
        vec![
            cut(5, "end", "window"),
            cut(8, "start", "window"),
            cut(units(&read["renderedText"]), "end", "caretSide")
        ]
    );
}

/// A walk stopped before it reached the caret: the helper places the caret block after the last
/// block read, and both sides of that block are cut, as is the end of the last block read.
#[test]
fn a_stopped_walk_cuts_around_a_caret_block_placed_after_it() {
    let read = cut_read(
        json!([{"kind": "text", "text": "Alpha"}, {"kind": "caret", "text": "\u{2038}"}]),
        json!(["x", "", "y"]),
        json!("asked"),
    );
    assert_eq!(read["renderedText"], "Alpha\n» x‸y");
    assert_eq!(
        cut_list(&read),
        vec![
            cut(5, "end", "window"),
            cut(8, "start", "window"),
            cut(11, "end", "window")
        ]
    );
    // A caret block before the last block read is not cut by the stop.
    let read = cut_read(
        json!([{"kind": "caret", "text": "\u{2038}"}, {"kind": "text", "text": "Alpha"}]),
        json!(["x", "", "y"]),
        json!("asked"),
    );
    assert_eq!(
        cut_list(&read),
        vec![cut(units(&read["renderedText"]), "end", "window")]
    );
}

/// `stopped` is a flag; the caret's cuts are reported when its text is not drawn too.
#[test]
fn stopped_is_a_flag_and_caret_cuts_need_no_caret_block() {
    let request = json!({"blocks": [{"kind": "text", "text": "Alpha"}], "caret": ["", "", ""], "stopped": "yes"});
    assert_eq!(
        crate::context::process(&serde_json::to_vec(&request).unwrap()),
        Err(1)
    );
    let read = cut_read(
        json!([{"kind": "text", "text": "Alpha"}]),
        json!(["ab".repeat(1_001), "", ""]),
        Value::Null,
    );
    assert_eq!(read["renderedText"], "Alpha");
    assert_eq!(read["caretCuts"], json!({"before": true, "after": false}));
    assert!(read.get("cuts").is_none());
}
