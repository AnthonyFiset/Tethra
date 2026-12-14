/**
 * The question before a link that hands a user name or a password to the host
 * it leads to. Such a name is often there to be taken for the host, so the
 * host stands on a line of its own.
 */

import { useSyncExternalStore, type RefObject } from "react";

import { Button } from "../components/ui/Button";
import { Dialog } from "../components/ui/Dialog";
import {
  answerLinkQuestion,
  cancelLinkQuestion,
  getLinkQuestion,
  subscribeLinkQuestions,
  type LinkQuestion,
} from "./links";
import { linkQuestionCopy } from "./pure/linkMessages";
import type { WebTarget } from "./pure/linkText";
import {
  QuestionSentences,
  useQuestionOnShow,
  useQuestionPlace,
  type Place,
} from "./sessionQuestion";

interface LinkConfirmDialogProps extends Place {
  sessionId: string;
}

/**
 * Asks a session's question, when it has one and its terminal is on screen.
 * Draws nothing otherwise.
 */
export function LinkConfirmDialog({
  sessionId,
  visible,
  active,
}: LinkConfirmDialogProps): React.JSX.Element | null {
  const read = (): LinkQuestion | undefined => getLinkQuestion(sessionId);
  const question = useSyncExternalStore(subscribeLinkQuestions, read, read);
  const { onShow, place } = useQuestionPlace(
    sessionId,
    question?.id,
    { visible, active },
    cancelLinkQuestion,
  );
  return question && onShow ? <QuestionDialog question={question} place={place} /> : null;
}

function QuestionDialog({
  question,
  place,
}: {
  question: LinkQuestion;
  place: RefObject<Place>;
}): React.JSX.Element {
  const { sessionId, id, target, shownHost } = question;
  const copy = linkQuestionCopy(target, shownHost);
  const { confirmProps, mayAnswer } = useQuestionOnShow({
    sessionId,
    id,
    place,
    cancel: cancelLinkQuestion,
  });
  const cancel = (): void => answerLinkQuestion(sessionId, id, false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
      title={copy.title}
      description={<QuestionSentences sentences={copy.sentences} />}
      footer={
        <>
          <Button onClick={cancel}>Cancel</Button>
          <Button
            variant="primary"
            {...confirmProps}
            onClick={() => {
              if (mayAnswer()) answerLinkQuestion(sessionId, id, true);
            }}
          >
            {copy.confirm}
          </Button>
        </>
      }
    >
      <LinkAddress target={target} />
    </Dialog>
  );
}

/** Where a link leads: the host, whole, and the rest of its address. */
export function LinkAddress({ target }: { target: WebTarget }): React.JSX.Element {
  const { host, rest } = linkQuestionCopy(target);
  return (
    <div
      role="group"
      aria-label="Where the link goes"
      className="rounded-md border border-line bg-base px-3 py-2 font-mono text-ui break-all [font-variant-ligatures:none]"
    >
      <div data-selectable className="text-fg">
        {host}
      </div>
      {rest && (
        <div data-selectable className="text-fg-muted">
          {rest}
        </div>
      )}
    </div>
  );
}
