import { useGT } from "gt-react";
import { type KeyboardEvent, type ReactNode, useRef } from "react";

import { cn } from "~/lib/utils";

/**
 * Arrow keys move between the new-thread project's chips, and
 * typing a project's name while a chip has focus jumps to it.
 */
export function ProjectChipRow(props: {
  readonly label: string;
  readonly className?: string;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const typed = useRef({ text: "", at: 0 });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const chips = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
    const index = chips.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      chips[(index + step + chips.length) % chips.length]?.focus();
      return;
    }
    if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
    const now = event.timeStamp;
    typed.current = {
      text: (now - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase(),
      at: now,
    };
    const match = chips.find((chip) =>
      chip.textContent?.trim().toLowerCase().startsWith(typed.current.text),
    );
    if (match) {
      event.preventDefault();
      match.focus();
    }
  };
  return (
    <div
      role="group"
      aria-label={gt`Project: ${{ name: props.label }}`}
      onKeyDown={onKeyDown}
      className={cn("flex max-w-2xl flex-wrap justify-center gap-1.5", props.className)}
    >
      {props.children}
    </div>
  );
}
