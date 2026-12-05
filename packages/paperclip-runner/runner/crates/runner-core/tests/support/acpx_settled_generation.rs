// A settled Claude turn keeps its provider generation until the next command
// that needs a fresh one: the next turn.start replaces it, park preparation
// replaces it under its deadline, and a close suspends it. Nothing replaces it
// between commands, so a controller close never waits behind a provider start.
use super::*;

fn live_providers(harness: &Harness) -> Vec<Value> {
    harness
        .fixture
        .process_starts()
        .into_iter()
        .map(|line| line["processStart"].clone())
        .filter(alive)
        .collect()
}

fn start_follow_up(harness: &mut Harness, turn: &str) -> (Vec<Value>, Vec<String>) {
    let before = harness.fixture.journal().len();
    let execution = harness.execute(
        "turn.start",
        json!({"turnId": turn, "text": "Complete the work."}),
    );
    let mut events = execution
        .events
        .iter()
        .map(|(kind, _, payload)| json!({"type":kind,"payload":payload}))
        .collect::<Vec<_>>();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !events
        .iter()
        .any(|event: &Value| event["type"] == "turn.completed")
    {
        assert!(Instant::now() < deadline, "no completed provider turn");
        events.extend(harness.drain());
    }
    events.extend(harness.drain());
    let commands = commands_after(&harness.fixture.journal(), before);
    (events, commands)
}

fn reconciled(events: &[Value]) -> &Value {
    &events
        .iter()
        .find(|event| event["type"] == "session.reconciled")
        .expect("the turn reports the replaced provider process")["payload"]
}

#[test]
fn a_settled_turn_keeps_its_provider_until_the_next_turn_replaces_it() {
    let mut harness = Harness::new();
    let old_pid = harness.opened["processId"].clone();
    harness.complete_turn("first");
    let before = harness.fixture.journal().len();
    assert_eq!(harness.drain(), Vec::<Value>::new());
    assert_eq!(
        commands_after(&harness.fixture.journal(), before),
        Vec::<String>::new(),
        "polling a settled generation sends it nothing"
    );
    assert_eq!(live_providers(&harness), [old_pid.clone()]);

    let (events, commands) = start_follow_up(&mut harness, "second");
    assert_eq!(commands[..2], ["session.suspend", "initialize"]);
    assert_eq!(reconciled(&events)["previousProcessId"], old_pid);
    assert!(!alive(&old_pid));
    assert_eq!(harness.fixture.process_starts().len(), 2);
    assert_eq!(live_providers(&harness).len(), 1);
    harness.executor.shutdown().unwrap();
    assert_eq!(live_providers(&harness), Vec::<Value>::new());
}

#[test]
fn a_slow_provider_start_cannot_delay_the_close_of_a_settled_turn() {
    let mut harness = Harness::new();
    let old_pid = harness.opened["processId"].clone();
    harness.complete_turn("first");
    // Any provider start would now take 10 seconds, twice the controller's
    // drain deadline.
    harness.fixture.fault("slow-open");
    let started = Instant::now();
    assert_eq!(
        harness.execute("runner.drain", json!({})).result["status"],
        "completed"
    );
    harness.execute("runner.suspend", json!({}));
    let elapsed = started.elapsed();
    harness.fixture.fault("");
    assert!(
        elapsed < Duration::from_secs(2),
        "the close took {elapsed:?}"
    );
    assert!(!alive(&old_pid));
    let state = harness.fixture.state();
    assert_eq!(state["lifecycle"], "suspended");
    assert_eq!(state["providerExitUnconfirmed"], false);
    assert_eq!(
        harness.fixture.process_starts().len(),
        1,
        "the close never starts a provider"
    );
    harness.executor.shutdown().unwrap();
}

#[test]
fn a_late_callback_from_the_settled_generation_cannot_block_its_close_or_reach_the_next_turn() {
    let mut harness = Harness::new();
    let old_pid = harness.opened["processId"].clone();
    harness.complete_turn("first");
    harness.fixture.fault("late-tool-after-suspend");
    harness.execute("runner.suspend", json!({}));
    harness.fixture.fault("");
    assert!(!alive(&old_pid));
    assert_eq!(harness.fixture.state()["lifecycle"], "suspended");
    let events = harness.complete_turn("second");
    assert!(events
        .iter()
        .any(|event| event["type"] == "session.resumed"));
    assert!(!format!("{events:?}").contains("late-call"));
    assert!(!format!("{events:?}").contains("late-old-generation"));
    assert_eq!(harness.fixture.process_starts().len(), 2);
    harness.executor.shutdown().unwrap();
    assert_eq!(live_providers(&harness), Vec::<Value>::new());
}

#[test]
fn the_replaced_generation_late_callback_never_reaches_the_next_turn() {
    let mut harness = Harness::new();
    harness.complete_turn("first");
    harness.fixture.fault("late-tool-after-suspend");
    let (events, commands) = start_follow_up(&mut harness, "second");
    harness.fixture.fault("");
    assert_eq!(commands[..2], ["session.suspend", "initialize"]);
    assert!(!format!("{events:?}").contains("late-call"));
    assert!(!format!("{events:?}").contains("late-old-generation"));
    assert_eq!(harness.drain(), Vec::<Value>::new());
    assert_eq!(harness.fixture.process_starts().len(), 2);
    harness.executor.shutdown().unwrap();
}

#[test]
fn a_failed_replacement_fails_the_next_turn_closed_and_leaves_no_provider() {
    let mut harness = Harness::new();
    let old_pid = harness.opened["processId"].clone();
    harness.complete_turn("first");
    harness.fixture.fault("reject-open");
    let first = harness
        .executor
        .execute(&command(
            90,
            "turn.start",
            json!({"turnId": "second", "text": "Complete the work."}),
        ))
        .unwrap_err()
        .to_string();
    harness.fixture.fault("");
    assert!(
        first.starts_with("ACPX turn start failed closed:") && first.contains("session.open"),
        "{first}"
    );
    assert!(harness
        .executor
        .execute(&command(
            91,
            "turn.start",
            json!({"turnId": "third", "text": "Complete the work."}),
        ))
        .is_err());
    assert!(!alive(&old_pid));
    assert_eq!(live_providers(&harness), Vec::<Value>::new());
    harness.executor.shutdown().unwrap();
}

#[test]
fn cancellation_after_a_settled_turn_is_already_settled() {
    let mut harness = Harness::new();
    harness.complete_turn("first");
    for kind in ["run.cancel", "turn.interrupt", "turn.stop"] {
        let result = harness.execute(kind, json!({})).result;
        assert_eq!(result["status"], "already_settled", "{kind}");
    }
    assert_eq!(harness.fixture.process_starts().len(), 1);
    let (_, commands) = start_follow_up(&mut harness, "second");
    assert_eq!(commands[..2], ["session.suspend", "initialize"]);
    assert_eq!(harness.fixture.process_starts().len(), 2);
    harness.executor.shutdown().unwrap();
}
