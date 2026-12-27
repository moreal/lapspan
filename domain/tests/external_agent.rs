use lapspan_domain::external_agent::*;
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
struct World {
    session: Session,
    in_flight: Option<Action>,
    keys: u8,
    key_works: bool,
    sandbox: bool,
    prompts: u8,
    prompt_runs: bool,
    cancelled: bool,
}

fn start() -> World {
    World {
        session: Session::default(),
        in_flight: None,
        keys: 0,
        key_works: false,
        sandbox: false,
        prompts: 0,
        prompt_runs: false,
        cancelled: false,
    }
}

fn effects(world: World, action: Action) -> Vec<(World, Reply)> {
    let mut done = world;
    match action {
        Action::Reserve => {
            return vec![
                (world, Reply::Done),
                (world, Reply::OverBudget),
                (world, Reply::Refused),
            ];
        }
        Action::CreateKey => {
            done.keys += 1;
            done.key_works = true;
            return vec![(done, Reply::Done), (world, Reply::Refused)];
        }
        Action::LocateKey if world.keys == 0 => return vec![(world, Reply::Absent)],
        Action::LocateKey => {}
        Action::DisableKey => done.key_works = false,
        Action::DeleteKey => {
            done.keys = 0;
            done.key_works = false;
        }
        Action::CreateSandbox => {
            done.sandbox = true;
            return vec![
                (done, Reply::Done),
                (world, Reply::Refused),
                (world, Reply::Expired),
            ];
        }
        Action::LocateSandbox if !world.sandbox => return vec![(world, Reply::Absent)],
        Action::LocateSandbox => {}
        Action::DeleteSandbox => {
            done.sandbox = false;
            done.prompt_runs = false;
        }
        Action::Upload => return vec![(world, Reply::Done), (world, Reply::Refused)],
        Action::SendPrompt => {
            done.prompts += 1;
            done.prompt_runs = true;
            return vec![(done, Reply::Done), (world, Reply::Refused)];
        }
        Action::PollPrompt => {
            done.prompt_runs = false;
            return vec![
                (world, Reply::Unknown),
                (done, Reply::PromptEnded),
                (done, Reply::PromptFailed),
            ];
        }
        Action::Collect => {
            return vec![
                (world, Reply::Done),
                (world, Reply::Question),
                (world, Reply::Refused),
            ];
        }
        Action::StopPrompt => done.prompt_runs = false,
        Action::Settle => return vec![(world, Reply::Done), (world, Reply::Refused)],
    }
    vec![(done, Reply::Done)]
}

fn successors(world: World) -> Vec<World> {
    let mut next = Vec::new();
    match world.in_flight {
        None => {
            if let Some(action) = world.session.next() {
                next.push(World {
                    session: world.session.begin(),
                    in_flight: Some(action),
                    ..world
                });
            }
        }
        Some(action) => {
            for (after, reply) in effects(world, action) {
                let settled = World {
                    in_flight: None,
                    ..after
                };
                next.push(World {
                    session: world.session.finish(action, reply).unwrap(),
                    ..settled
                });
                next.push(World {
                    session: world.session.finish(action, Reply::Unknown).unwrap(),
                    ..settled
                });
                next.push(World {
                    session: world.session.finish(action, Reply::NotSent).unwrap(),
                    in_flight: None,
                    ..world
                });
                next.push(World {
                    session: world.session.recover(),
                    ..settled
                });
            }
        }
    }
    next.push(World {
        session: world.session.recover(),
        in_flight: None,
        ..world
    });
    if world.in_flight.is_none() {
        next.push(World {
            session: world.session.cancel(),
            cancelled: world.cancelled || world.session.outcome.is_none(),
            ..world
        });
        if world.session.step == Step::Running {
            next.push(World {
                session: world.session.deadline_passed(),
                ..world
            });
        }
    }
    next
}

fn explore() -> HashMap<World, Vec<World>> {
    let mut graph = HashMap::new();
    let mut queue = VecDeque::from([start()]);
    while let Some(world) = queue.pop_front() {
        if graph.contains_key(&world) {
            continue;
        }
        let next = successors(world);
        queue.extend(next.iter().copied());
        graph.insert(world, next);
    }
    graph
}

#[test]
fn every_order_of_replies_crashes_and_cancellations_keeps_the_session_safe() {
    let graph = explore();
    assert!(graph.len() > 100, "explored {}", graph.len());
    for world in graph.keys() {
        assert!(world.prompts <= 1, "second prompt: {world:?}");
        if world.session.step == Step::Released {
            assert!(
                world.keys == 0 && !world.sandbox && !world.prompt_runs,
                "released with resources: {world:?}"
            );
            assert!(world.session.outcome.is_some(), "{world:?}");
            assert_eq!(world.session.next(), None);
        }
        if world.cancelled {
            assert_eq!(world.session.outcome, Some(Outcome::Cancelled), "{world:?}");
        }
        if world.session.outcome == Some(Outcome::Candidate) {
            assert_eq!(world.prompts, 1, "{world:?}");
            assert_eq!(world.session.prompt, Prompt::Ended);
        }
        if world.in_flight == Some(Action::DeleteSandbox) {
            assert!(!world.key_works, "key outlives its sandbox: {world:?}");
        }
        if matches!(
            world.in_flight,
            Some(Action::CreateSandbox | Action::Upload | Action::SendPrompt)
        ) {
            assert!(world.session.outcome.is_none(), "{world:?}");
        }
    }
}

#[test]
fn every_reachable_session_can_still_be_released() {
    let graph = explore();
    let mut previous: HashMap<World, Vec<World>> = HashMap::new();
    for (world, next) in &graph {
        for after in next {
            previous.entry(*after).or_default().push(*world);
        }
    }
    let mut reached: HashSet<World> = graph
        .keys()
        .copied()
        .filter(|world| world.session.step == Step::Released)
        .collect();
    let mut queue: VecDeque<_> = reached.iter().copied().collect();
    while let Some(world) = queue.pop_front() {
        for before in previous.get(&world).into_iter().flatten() {
            if reached.insert(*before) {
                queue.push_back(*before);
            }
        }
    }
    assert_eq!(reached.len(), graph.len());
}

#[test]
fn only_a_released_session_allows_one_more_attempt() {
    let released = |outcome| Session {
        step: Step::Released,
        outcome: Some(outcome),
        ..Session::default()
    };
    assert_eq!(next_attempt(&[], false), Some(Start::First));
    assert_eq!(
        next_attempt(&[released(Outcome::Lost)], false),
        Some(Start::Recovery)
    );
    assert_eq!(
        next_attempt(&[released(Outcome::Candidate)], true),
        Some(Start::Repair)
    );
    assert_eq!(next_attempt(&[released(Outcome::Candidate)], false), None);
    for outcome in [
        Outcome::Cancelled,
        Outcome::DeadlinePassed,
        Outcome::Refused,
        Outcome::AgentFailed,
        Outcome::InvalidResult,
    ] {
        assert_eq!(
            next_attempt(&[released(outcome)], true),
            None,
            "{outcome:?}"
        );
    }
    let unpaid = released(Outcome::OverBudget);
    assert_eq!(next_attempt(&[unpaid, unpaid], false), Some(Start::First));
    assert_eq!(
        next_attempt(&[released(Outcome::Lost), unpaid], false),
        Some(Start::Recovery)
    );
    assert_eq!(
        next_attempt(&[released(Outcome::Candidate), unpaid], true),
        Some(Start::Repair)
    );
    let cleaning = Session {
        step: Step::Cleaning,
        ..released(Outcome::Lost)
    };
    assert_eq!(next_attempt(&[cleaning], false), None);
    assert_eq!(
        next_attempt(
            &[released(Outcome::Lost), released(Outcome::Candidate)],
            true
        ),
        None
    );
}

#[test]
fn an_unanswered_follow_up_is_never_pending_again_after_a_restart() {
    assert_eq!(FollowUp::Sending.recover(), FollowUp::Unconfirmed);
    for state in [
        FollowUp::Pending,
        FollowUp::Steered,
        FollowUp::Late,
        FollowUp::NotDelivered,
        FollowUp::Unconfirmed,
    ] {
        assert_eq!(state.recover(), state);
    }
}

#[test]
fn cleanup_becomes_a_notice_after_fifteen_minutes() {
    let cleaning = Session::default().cancel();
    assert_eq!(cleaning.step, Step::Released);
    let cleaning = Session {
        key: Key::Active,
        reserved: true,
        ..Session::default()
    }
    .cancel();
    assert_eq!(cleaning.step, Step::Cleaning);
    assert!(!cleanup_incomplete(
        &cleaning,
        1_000,
        1_000 + CLEANUP_NOTICE_MS - 1
    ));
    assert!(cleanup_incomplete(
        &cleaning,
        1_000,
        1_000 + CLEANUP_NOTICE_MS
    ));
    assert_eq!(cleanup_retry_ms(0), 5_000);
    assert_eq!(cleanup_retry_ms(40), 600_000);
}

#[test]
fn a_backend_without_status_cannot_run_unattended() {
    let native = Capabilities {
        start: Support::Native,
        list: Support::Native,
        status: Support::Native,
        events: Support::Native,
        follow_up: Support::Native,
        stop: Support::Native,
        collect: Support::Native,
        release: Support::Native,
    };
    assert!(native.runs_unattended());
    let reason = "No status command is documented.".to_owned();
    assert!(!Capabilities {
        status: Support::Unsupported {
            reason: reason.clone()
        },
        ..native.clone()
    }
    .runs_unattended());
    assert!(Capabilities {
        events: Support::Unsupported { reason },
        ..native
    }
    .runs_unattended());
}
