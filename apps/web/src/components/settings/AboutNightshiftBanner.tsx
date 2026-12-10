import { T, useGT } from "gt-react";
import { FolderIcon, MoonIcon, ServerIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";

export function AboutNightshiftBanner({ className }: { readonly className?: string }) {
  const gt = useGT();

  return (
    <section
      aria-label={gt`Nightshift`}
      className={cn(
        "rounded-xl border border-border/60 bg-card/40 p-4 text-foreground shadow-xs/5 sm:p-5",
        className,
      )}
    >
      <div className="flex items-start gap-3.5">
        <div
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-warning/30 bg-warning-surface text-warning"
        >
          <MoonIcon className="size-5" />
        </div>

        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              <T>Nightshift</T>
            </h2>
            <Badge variant="outline" size="sm">
              <T>Unofficial fork</T>
            </Badge>
          </div>

          <p className="max-w-2xl text-pretty text-xs leading-relaxed text-muted-foreground">
            <T>
              Nightshift is an unofficial fork based on the MIT-licensed T3 Code source code. It is
              not affiliated with, endorsed by, or maintained by T3 Tools, Inc.
            </T>
          </p>

          <dl className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-1 text-xs text-muted-foreground">
            <div className="flex items-center gap-1.5">
              <FolderIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <dt className="font-medium text-foreground">
                <T>Data directory:</T>
              </dt>
              <dd className="flex items-center gap-1.5">
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  ~/.nightshift
                </code>
                <span className="text-muted-foreground">
                  (<code className="font-mono text-2xs">NIGHTSHIFT_HOME</code>)
                </span>
              </dd>
            </div>

            <div className="flex items-center gap-1.5">
              <ServerIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <dt className="font-medium text-foreground">
                <T>Default port:</T>
              </dt>
              <dd>
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-foreground">
                  3783
                </code>
              </dd>
            </div>
          </dl>
        </div>
      </div>
    </section>
  );
}
