/** The question before a tab closes in which something runs (see closeTabs.ts). */
import type { RefObject } from "react";

import { Button } from "../components/ui/Button";
import { Dialog } from "../components/ui/Dialog";
import { type Place, QuestionSentences, useQuestionOnShow } from "../terminal/sessionQuestion";
import type { OpenQuestion } from "./closeTabs";

export function CloseQuestionDialog({
  open,
  place,
}: {
  open: OpenQuestion | undefined;
  /** Where the terminal stands that gets the keyboard back. */
  place: RefObject<Place>;
}): React.JSX.Element | null {
  // Each question is a dialog of its own, with its own time on show.
  return open ? <Question key={open.id} open={open} place={place} /> : null;
}

function Question({
  open,
  place,
}: {
  open: OpenQuestion;
  place: RefObject<Place>;
}): React.JSX.Element {
  const { id, sessionId, question, answer } = open;
  const cancel = (): void => answer(null);
  const { confirmProps, mayAnswer } = useQuestionOnShow({ sessionId, id, place, cancel });
  const end = (
    <Button
      variant="danger"
      onClick={() => {
        if (mayAnswer()) answer("end");
      }}
    >
      {question.endLabel}
    </Button>
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) cancel();
      }}
      title={question.title}
      description={<QuestionSentences sentences={question.sentences} />}
      // The dialog has no body, which would keep the text clear of the buttons.
      header={<div className="h-0" />}
      footer={
        question.canKeep ? (
          <>
            <Button onClick={cancel}>Cancel</Button>
            {end}
            <Button
              variant="primary"
              {...confirmProps}
              onClick={() => {
                if (mayAnswer()) answer("keep");
              }}
            >
              Keep running
            </Button>
          </>
        ) : (
          // Nothing here can be left running, so Enter leaves the tab open.
          <>
            {end}
            <Button variant="primary" {...confirmProps} onClick={cancel}>
              Cancel
            </Button>
          </>
        )
      }
    />
  );
}
