import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ConcordAgentIdCopyButton } from "./ConcordAgentIdCopyButton";

it("copies the managed Concord address without opening the row", async () => {
  const onOpen = vi.fn();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  try {
    await using screen = await render(
      <div onClick={onOpen}>
        <ConcordAgentIdCopyButton
          threadRef={scopeThreadRef(
            EnvironmentId.make("environment-codex-mcp"),
            ThreadId.make("thread-launch-mcp-servers"),
          )}
        />
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Copy Concord agent ID" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("desktop:e81eb8400884801dbd5767ad");
    expect(onOpen).not.toHaveBeenCalled();
    await expect.element(screen.getByRole("status")).toHaveTextContent("Concord agent ID copied");
  } finally {
    writeText.mockRestore();
  }
});
