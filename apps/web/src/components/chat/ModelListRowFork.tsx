import { useGT } from "gt-react";
import { PencilIcon } from "lucide-react";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function modelListRowTitle(
  customLabel: string | undefined,
  defaultDisplayName: string,
  element: HTMLElement,
): string {
  if (customLabel) {
    return `${customLabel} (${defaultDisplayName})`;
  }
  return element.scrollWidth > element.clientWidth ? defaultDisplayName : "";
}

export function ModelListRowRenameButton(props: { onStartRename: () => void }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          className="hidden group-hover:inline-flex group-data-highlighted:inline-flex focus-visible:inline-flex pointer-coarse:inline-flex"
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            props.onStartRename();
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
          aria-label={gt`Rename model`}
        >
          <PencilIcon className="size-3" />
        </Button>
      }
      label={gt`Rename model (F2)`}
      align="center"
    />
  );
}
