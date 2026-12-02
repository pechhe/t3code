import { T, Var } from "gt-react";

/**
 * The draft hero in a separate space. The draft already belongs to the space's project, so
 * there is no project chooser, and no Mod+letter listener that would pick another project.
 */
export function SpaceDraftHeadline(props: { readonly projectTitle: string }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
        <T>What can I help with?</T>
      </h1>
      <p className="mt-2 w-full truncate text-center text-muted-foreground text-sm">
        <T>
          In{" "}
          <span className="font-medium text-foreground">
            <Var>{props.projectTitle}</Var>
          </span>
        </T>
      </p>
    </div>
  );
}
