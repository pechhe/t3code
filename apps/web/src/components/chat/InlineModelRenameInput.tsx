import { useGT } from "gt-react";
import { useRef } from "react";
import { RotateCcwIcon } from "lucide-react";
import { Button } from "../ui/button";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function InlineModelRenameInput(props: {
  initialValue: string;
  placeholder: string;
  hasCustomLabel: boolean;
  inputClassName?: string;
  onCommit: (nextName: string, restoreFocus: boolean) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const focusedRef = useRef(false);
  const handledRef = useRef(false);

  const commit = (value: string, restoreFocus: boolean) => {
    if (handledRef.current) return;
    handledRef.current = true;
    props.onCommit(value, restoreFocus);
  };

  const cancel = () => {
    if (handledRef.current) return;
    handledRef.current = true;
    props.onCancel();
  };

  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-1"
      onMouseDown={(event) => {
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
      }}
    >
      <input
        ref={(node) => {
          if (node && !focusedRef.current) {
            focusedRef.current = true;
            node.focus();
            node.select();
          }
        }}
        type="text"
        defaultValue={props.initialValue}
        placeholder={props.placeholder}
        aria-label={gt`Model name`}
        autoFocus
        className={cn(
          "h-6 min-w-0 flex-1 rounded border border-ring/60 bg-background px-1.5 text-sm font-normal leading-snug text-foreground outline-none",
          props.inputClassName,
        )}
        onMouseDown={(event) => {
          event.stopPropagation();
        }}
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
        onClick={(event) => {
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
          if (event.key === "Enter") {
            event.preventDefault();
            event.nativeEvent.stopImmediatePropagation();
            commit(event.currentTarget.value, true);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.nativeEvent.stopImmediatePropagation();
            cancel();
          }
        }}
        onBlur={(event) => {
          commit(event.currentTarget.value, false);
        }}
      />
      {props.hasCustomLabel ? (
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Reset model name`}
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
                commit("", true);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
              }}
            >
              <RotateCcwIcon className="size-3" />
            </Button>
          }
          label={gt`Reset to default name`}
          align="center"
        />
      ) : null}
    </div>
  );
}
