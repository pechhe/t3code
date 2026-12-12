import { autonomousRunDeadlineAt } from "@t3tools/contracts";
import { T, useLocale, Var } from "gt-react";

export function RunDeadline({ run }: { run: Parameters<typeof autonomousRunDeadlineAt>[0] }) {
  const locale = useLocale();
  const iso = autonomousRunDeadlineAt(run);
  const deadline = Date.parse(iso);
  const timeZone = "Europe/London";
  const weekday = new Intl.DateTimeFormat(locale, { timeZone, weekday: "short" }).format(deadline);
  const time = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(deadline);
  return (
    <time dateTime={iso} className="block text-xs text-muted-foreground">
      <T>
        Until <Var>{`${weekday} ${time}`}</Var>
      </T>
    </time>
  );
}
