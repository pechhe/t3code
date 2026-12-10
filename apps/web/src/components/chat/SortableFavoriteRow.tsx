import { useDndMonitor } from "@dnd-kit/core";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { T } from "gt-react";
import { GripVerticalIcon } from "lucide-react";
import { createContext, use, useRef, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { ModelListRow } from "./ModelListRow";

/** The last favourite the composer slider shows, when more favourites follow it. */
export const ComposerBoundaryContext = createContext<string | null>(null);

export function ModelListSeparator({ leadingItem }: { leadingItem: string }) {
  if (use(ComposerBoundaryContext) !== leadingItem) return <div className="h-0.5" />;
  return (
    <div className="flex h-6 items-center gap-2 px-2 text-2xs text-muted-foreground/70">
      <span>
        <T>On the composer ↑</T>
      </span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

/** A favourite in the Favorites tab: the whole row drags, and its logo turns into a grip on hover. */
export function SortableModelListRow(
  props: Omit<React.ComponentProps<typeof ModelListRow>, "dragHandle"> & { sortableId: string },
) {
  const { sortableId, ...rowProps } = props;
  return (
    <SortableFavorite sortableId={sortableId}>
      <ModelListRow
        {...rowProps}
        dragHandle={
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 hidden w-8 items-center justify-center group-hover:flex pointer-coarse:flex"
          >
            <GripVerticalIcon className="size-3.5 text-muted-foreground" />
          </span>
        }
      />
    </SortableFavorite>
  );
}

/** Drags a favourite's row in the Favorites tab, the order the composer slider takes. */
export function SortableFavorite(props: { sortableId: string; children: ReactNode }) {
  const { sortableId } = props;
  // No sortable attributes: focus stays in the search box, and Alt+Up/Down moves the highlighted row.
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
  });
  // The click that ends a drag must not also pick the dropped model; it fires before this timer.
  const draggingRef = useRef(false);
  const settle = () => window.setTimeout(() => (draggingRef.current = false));
  useDndMonitor({
    onDragStart: () => (draggingRef.current = true),
    onDragEnd: settle,
    onDragCancel: settle,
  });
  return (
    <div
      ref={setNodeRef}
      // Capture, ahead of the item's own capture handler: it prevents default, and a prevented
      // press never starts a dnd-kit drag.
      onPointerDownCapture={(event) => listeners?.onPointerDown?.(event)}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("relative rounded-sm", isDragging && "z-10 bg-popover shadow-md")}
      onClickCapture={(event) => {
        if (!draggingRef.current) return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {props.children}
    </div>
  );
}
