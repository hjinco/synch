use super::{Failure, Outcome, Phase};
use serde::{Deserialize, Serialize};
use sync_simulation_host::{
    digest,
    replay::{
        events::{Event, Planned, Problem},
        verify_steps,
    },
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Execution {
    pub events: Vec<Event>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<Vec<Planned>>,
    pub result: Terminal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub(super) enum Terminal {
    Converged {
        state: String,
        writes: (u64, usize, usize),
    },
    Failed {
        phase: Phase,
        problem: Problem,
        diagnostic: String,
    },
}

impl Execution {
    pub fn new(
        (events, commands): (Vec<Event>, Vec<Planned>),
        result: &Result<Outcome, Failure>,
    ) -> Self {
        let result = match result {
            Ok(outcome) => {
                // Canonical ordered maps from the verified device views. Hash
                // only the logical state, never fresh ciphertext or secrets.
                let view = (
                    &outcome.files,
                    &outcome.ids,
                    &outcome.timeline,
                    &outcome.offline,
                );
                let bytes = serde_json::to_vec(&view).expect("maps of file names to bytes and IDs");
                Terminal::Converged {
                    state: digest(&bytes),
                    writes: outcome.writes,
                }
            }
            Err(error) => Terminal::Failed {
                phase: error.phase,
                problem: (&error.cause).into(),
                diagnostic: digest(error.cause.to_string().as_bytes()),
            },
        };
        Self {
            events,
            commands: Some(commands),
            result,
        }
    }

    pub fn verify(&self, actual: &Self) -> Result<(), String> {
        verify_steps("execution event", &self.events, &actual.events)?;
        if let Some(expected) = &self.commands {
            verify_steps(
                "planner command",
                expected,
                actual
                    .commands
                    .as_deref()
                    .ok_or("missing planner commands")?,
            )?;
        }
        if self.result != actual.result {
            return Err("replay diverged in terminal outcome".into());
        }
        Ok(())
    }
}
