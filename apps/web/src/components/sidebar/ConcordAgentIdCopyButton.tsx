import type { ScopedThreadRef } from "@t3tools/contracts";
import { desktopConcordAgentId } from "@t3tools/shared/concordAgentId";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useRef } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ConcordMark } from "../ConcordMark";
import { showAnchoredCopyErrorToast } from "../ui/anchoredCopyToast";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function ConcordAgentIdCopyButton({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const ref = useRef<HTMLButtonElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) => showAnchoredCopyErrorToast(ref, error),
  });
  const label = gt("Copy Concord agent ID");

  return (
    <SharedTooltipTrigger
      label={isCopied ? gt("Copied") : label}
      render={
        <Button
          ref={ref}
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          aria-label={label}
          className="size-4 shrink-0"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            copyToClipboard(
              desktopConcordAgentId(threadRef.environmentId, threadRef.threadId),
              undefined,
            );
          }}
        />
      }
    >
      {isCopied ? (
        <CheckIcon aria-hidden className="size-3 text-success" />
      ) : (
        <ConcordMark aria-hidden className="h-3 w-auto text-primary" />
      )}
      <span className="sr-only" role="status">
        {isCopied ? gt("Concord agent ID copied") : ""}
      </span>
    </SharedTooltipTrigger>
  );
}
