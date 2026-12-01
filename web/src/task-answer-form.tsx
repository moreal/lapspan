export function TaskAnswerForm(props: {
  label: string;
  busy: boolean;
  onAnswer: (answer: string) => void;
}) {
  return <form aria-label={props.label} onSubmit={(event) => {
    event.preventDefault();
    if (props.busy) return;
    const answer = new FormData(event.currentTarget).get("answer");
    if (typeof answer === "string" && answer.trim()) props.onAnswer(answer);
  }}>
    <label class="field">Your answer<textarea name="answer" class="input" required rows={3} maxlength={4096} /></label>
    <button class="review-action" type="submit" disabled={props.busy}>Send answer</button>
  </form>;
}
