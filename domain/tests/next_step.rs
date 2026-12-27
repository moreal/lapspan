use lapspan_domain::next_step::*;

const BOOL: [bool; 2] = [false, true];

fn implementations() -> impl Iterator<Item = Implementation> {
    use ImplementationState::*;
    [Queued, Running, Waiting, Succeeded, Failed, Cancelled]
        .into_iter()
        .flat_map(|state| {
            (0..64_u8).map(move |bits| Implementation {
                state,
                cancel_requested: bits & 1 != 0,
                open_question: bits & 2 != 0,
                over_budget: bits & 4 != 0,
                needs_executor: bits & 8 != 0,
                executor_configured: bits & 16 != 0,
                settled: bits & 32 != 0,
                cleanup_incomplete: false,
            })
        })
}

fn reviews() -> impl Iterator<Item = Review> {
    use ReviewPhase::*;
    [
        Planning, Waiting, Reviewing, Synthesizing, Cancelling, Completed, Partial, Failed,
        Cancelled,
    ]
    .into_iter()
    .flat_map(|phase| {
        [
            None,
            Some(ReviewObstacle::Workers),
            Some(ReviewObstacle::Budget),
            Some(ReviewObstacle::ModelRate),
            Some(ReviewObstacle::ModelAccess),
        ]
        .into_iter()
        .flat_map(move |obstacle| {
            BOOL.into_iter().flat_map(move |open_question| {
                BOOL.into_iter().map(move |settled| Review {
                    phase,
                    open_question,
                    obstacle,
                    settled,
                })
            })
        })
    })
}

#[test]
fn an_answer_is_requested_only_while_a_question_is_open() {
    for task in implementations() {
        assert_eq!(
            task.next_step() == Some(NextStep::Answer),
            task.state == ImplementationState::Waiting
                && task.open_question
                && !task.cancel_requested
        );
    }
    for review in reviews() {
        assert_eq!(
            review.next_step() == Some(NextStep::Answer),
            review.phase == ReviewPhase::Waiting && review.open_question
        );
    }
}

#[test]
fn work_that_needs_nobody_stays_out_of_the_inbox() {
    use ImplementationState::*;
    for task in implementations() {
        if task.cancel_requested
            || matches!(task.state, Running | Succeeded | Cancelled)
            || task.state == Failed && task.settled
        {
            assert_eq!(task.next_step(), None, "{task:?}");
        }
    }
    for review in reviews() {
        if matches!(
            review.phase,
            ReviewPhase::Cancelling | ReviewPhase::Completed | ReviewPhase::Cancelled
        ) || review.phase.incomplete() && review.settled
        {
            assert_eq!(review.next_step(), None, "{review:?}");
        }
    }
}

#[test]
fn every_unsettled_failure_has_a_step_a_person_can_take() {
    for task in implementations().filter(|task| {
        task.state == ImplementationState::Failed && !task.settled && !task.cancel_requested
    }) {
        let expected = if task.executor_configured {
            NextStep::DecideAfterFailure
        } else {
            NextStep::FixRuntime
        };
        assert_eq!(task.next_step(), Some(expected));
    }
    assert!(reviews()
        .filter(|review| review.phase.incomplete() && !review.settled)
        .all(|review| review.next_step().is_some()));
}

#[test]
fn a_plan_is_submitted_once_per_policy() {
    use SessionStatus::*;
    for status in [Proposing, Draft, Reviewing, Held, Registered] {
        for bits in 0..8_u8 {
            let plan = ResearchPlan {
                status,
                exists: bits & 1 != 0,
                over_limit: bits & 2 != 0,
                reviewed: bits & 4 != 0,
            };
            let expected = if !matches!(status, Draft | Held) {
                None
            } else if plan.exists && !plan.over_limit && !plan.reviewed {
                Some(NextStep::SubmitPlan)
            } else {
                Some(NextStep::RevisePlan)
            };
            assert_eq!(plan.next_step(), expected);
        }
    }
}

#[test]
fn an_unfinished_cleanup_is_shown_in_every_task_state() {
    for task in implementations() {
        assert_eq!(
            Implementation {
                cleanup_incomplete: true,
                ..task
            }
            .next_step(),
            Some(NextStep::CheckCleanup)
        );
    }
}
