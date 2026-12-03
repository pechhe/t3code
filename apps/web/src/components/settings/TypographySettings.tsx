import {
  DoneSound,
  NeedsYouSound,
  QueueSound,
  SendSound,
  SettleSound,
} from "@t3tools/contracts/settings";
import { COMPOSER_FINISHES, resolveComposerFinish } from "~/lib/composerFinish";
import { previewQueueSound, previewSendSound, previewSettleSound } from "~/lib/interfaceSounds";
import { previewThreadAlertSound } from "~/lib/threadAlertSounds";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  MAX_CODE_FONT_SIZE,
  MAX_INTERFACE_FONT_SIZE,
  MAX_PROMPT_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MIN_CODE_FONT_SIZE,
  MIN_INTERFACE_FONT_SIZE,
  MIN_PROMPT_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { isMacPlatform } from "../../lib/utils";
import { Input } from "../ui/input";
import {
  DEFAULT_CODE_FONT_STACK,
  DEFAULT_SANS_FONT_STACK,
  isFontFamilyAvailable,
  isMonospaceFamily,
  resolveDefaultFamilyLabel,
  resolveTerminalFontPreference,
  resolveTerminalFontSizePreference,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../../appearanceFonts";
import { AdvancedSettings } from "./AdvancedSettings";
import { CodeFontPreview, PromptFontPreview, TerminalFontPreview } from "./SettingsFontPreviews";
import { discoverInstalledFonts, FontFamilyPicker, useFontEnumeration } from "./FontFamilyPicker";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsRow,
  SettingsSection,
  useSettingsSearchTargetId,
  useInSettingsSearchResults,
} from "./settingsLayout";
import {
  isAdvancedTypographyTarget,
  revealSettingsSearchTarget,
  useSearchableSetting,
} from "./settingsSearch";

let fontDefaultFamilies: { readonly sans: string | null; readonly code: string | null } | undefined;

function resolveFontDefaultFamilies() {
  if (fontDefaultFamilies !== undefined) return fontDefaultFamilies;
  const families = {
    sans: resolveDefaultFamilyLabel(DEFAULT_SANS_FONT_STACK) ?? null,
    code: resolveDefaultFamilyLabel(DEFAULT_CODE_FONT_STACK) ?? null,
  };
  if (document.fonts.status === "loaded") fontDefaultFamilies = families;
  return families;
}

function useFontDefaultFamilies() {
  const gt = useGT();
  const settings = useScopedSettings();
  const [defaults] = useState(resolveFontDefaultFamilies);
  const sans = defaults.sans ?? gt("System default");
  return {
    sans,
    code: defaults.code ?? gt("System monospace"),
    interfaceFamily: settings.fontFamilySans.trim() || sans,
  };
}

function InterfaceFontRow({ preview }: { preview?: ReactNode }) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("interface-font")}
      resetLabel={gt("Reset interface font to default")}
      description={gt(
        "Menus, labels, your messages, and everything else outside agent responses and code.",
      )}
      defaultFamily={defaults.sans}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilySans}
      value={settings.fontFamilySans}
      onValueChange={(fontFamilySans) => updateSettings({ fontFamilySans })}
      onReset={() =>
        updateSettings({
          fontFamilySans: DEFAULT_UNIFIED_SETTINGS.fontFamilySans,
          fontSizeInterface: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
        })
      }
      size={{
        label: gt("Interface font size"),
        min: MIN_INTERFACE_FONT_SIZE,
        max: MAX_INTERFACE_FONT_SIZE,
        value: settings.fontSizeInterface,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeInterface,
        onChange: (fontSizeInterface) => updateSettings({ fontSizeInterface }),
      }}
      {...(preview !== undefined ? { preview } : {})}
    />
  );
}

function ResponseFontRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  // Sized with the interface; only the family is separate.
  return (
    <FontFamilySettingsRow
      {...searchableSetting("response-font")}
      description={gt("What agents write: replies, plans, and reasoning.")}
      defaultFamily={defaults.sans}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyResponse}
      value={settings.fontFamilyResponse}
      onValueChange={(fontFamilyResponse) => updateSettings({ fontFamilyResponse })}
      resetLabel={gt("Reset response font to default")}
      onReset={() =>
        updateSettings({ fontFamilyResponse: DEFAULT_UNIFIED_SETTINGS.fontFamilyResponse })
      }
    />
  );
}

function PromptFontRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("prompt-font")}
      resetLabel={gt("Reset prompt font to default")}
      description={gt("Only the box you write prompts in. Mono works well here.")}
      defaultFamily={defaults.interfaceFamily}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer}
      value={settings.fontFamilyComposer}
      onValueChange={(fontFamilyComposer) => updateSettings({ fontFamilyComposer })}
      onReset={() =>
        updateSettings({
          fontFamilyComposer: DEFAULT_UNIFIED_SETTINGS.fontFamilyComposer,
          fontSizePrompt: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
        })
      }
      size={{
        label: gt("Prompt font size"),
        min: MIN_PROMPT_FONT_SIZE,
        max: MAX_PROMPT_FONT_SIZE,
        value: settings.fontSizePrompt,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizePrompt,
        onChange: (fontSizePrompt) => updateSettings({ fontSizePrompt }),
      }}
      preview={<PromptFontPreview />}
    />
  );
}

function CodeFontRow({
  title,
  resetLabel,
  description,
  preview,
}: {
  title?: string;
  resetLabel?: string;
  description?: string;
  preview?: ReactNode;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("code-font")}
      {...(title !== undefined ? { title } : {})}
      resetLabel={resetLabel ?? gt("Reset code font to default")}
      description={description ?? gt("Code blocks, diffs, and file previews.")}
      defaultFamily={defaults.code}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyCode}
      value={settings.fontFamilyCode}
      onValueChange={(fontFamilyCode) => updateSettings({ fontFamilyCode })}
      onReset={() =>
        updateSettings({
          fontFamilyCode: DEFAULT_UNIFIED_SETTINGS.fontFamilyCode,
          fontSizeCode: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
        })
      }
      requireMonospace
      size={{
        label: gt("Code font size"),
        min: MIN_CODE_FONT_SIZE,
        max: MAX_CODE_FONT_SIZE,
        value: settings.fontSizeCode,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeCode,
        onChange: (fontSizeCode) => updateSettings({ fontSizeCode }),
      }}
      preview={preview ?? <CodeFontPreview />}
    />
  );
}

function TerminalFontRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const defaults = useFontDefaultFamilies();
  return (
    <FontFamilySettingsRow
      {...searchableSetting("terminal-font")}
      resetLabel={gt("Reset terminal font to default")}
      description={gt("Terminal output, independent from code blocks and diffs.")}
      defaultFamily={defaults.code}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal}
      value={settings.fontFamilyTerminal}
      onValueChange={(fontFamilyTerminal) => updateSettings({ fontFamilyTerminal })}
      onReset={() =>
        updateSettings({
          fontFamilyTerminal: DEFAULT_UNIFIED_SETTINGS.fontFamilyTerminal,
          fontSizeTerminal: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
        })
      }
      requireMonospace
      size={{
        label: gt("Terminal font size"),
        min: MIN_TERMINAL_FONT_SIZE,
        max: MAX_TERMINAL_FONT_SIZE,
        value: settings.fontSizeTerminal,
        defaultValue: DEFAULT_UNIFIED_SETTINGS.fontSizeTerminal,
        onChange: (fontSizeTerminal) => updateSettings({ fontSizeTerminal }),
      }}
      preview={
        <TerminalFontPreview
          family={resolveTerminalFontPreference({
            advanced: true,
            code: settings.fontFamilyCode,
            terminal: settings.fontFamilyTerminal,
          })}
          size={settings.fontSizeTerminal}
        />
      }
    />
  );
}

function ThemeTypefaceRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("theme-typeface")}
      description={gt(
        "A theme that has its own typeface sets the interface and prompt font, over the ones chosen here. Replies keep their font.",
      )}
      resetAction={
        settings.themeTypeface !== DEFAULT_UNIFIED_SETTINGS.themeTypeface ? (
          <SettingResetButton
            ariaLabel={gt("Reset theme typeface to default")}
            onClick={() =>
              updateSettings({ themeTypeface: DEFAULT_UNIFIED_SETTINGS.themeTypeface })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.themeTypeface}
          onCheckedChange={(checked) => updateSettings({ themeTypeface: Boolean(checked) })}
          aria-label={gt("Let themes set the typeface")}
        />
      }
    />
  );
}

function FontSmoothingRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!isMacPlatform(navigator.platform)) return null;
  return (
    <SettingsRow
      {...searchableSetting("font-smoothing")}
      description={gt("Use thinner grayscale text smoothing instead of the macOS default.")}
      resetAction={
        settings.fontSmoothing !== DEFAULT_UNIFIED_SETTINGS.fontSmoothing ? (
          <SettingResetButton
            ariaLabel={gt("Reset font smoothing to default")}
            onClick={() =>
              updateSettings({ fontSmoothing: DEFAULT_UNIFIED_SETTINGS.fontSmoothing })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.fontSmoothing}
          onCheckedChange={(checked) => updateSettings({ fontSmoothing: Boolean(checked) })}
          aria-label={gt("Font smoothing")}
        />
      }
    />
  );
}

function WordWrapRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("word-wrap")}
      description={gt("Wrap long lines in code blocks, diffs, and file previews by default.")}
      resetAction={
        settings.wordWrap !== DEFAULT_UNIFIED_SETTINGS.wordWrap ? (
          <SettingResetButton
            ariaLabel={gt("Reset word wrapping to default")}
            onClick={() => updateSettings({ wordWrap: DEFAULT_UNIFIED_SETTINGS.wordWrap })}
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.wordWrap}
          onCheckedChange={(checked) => updateSettings({ wordWrap: Boolean(checked) })}
          aria-label={gt("Wrap code, diffs, and file previews by default")}
        />
      }
    />
  );
}

function InterfaceSoundsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("interface-sounds")}
      description={gt(
        "Play a click when you press the composer's controls and a tick as you pass sidebar items.",
      )}
      resetAction={
        settings.interfaceSounds !== DEFAULT_UNIFIED_SETTINGS.interfaceSounds ? (
          <SettingResetButton
            ariaLabel={gt("Reset interface sounds to default")}
            onClick={() =>
              updateSettings({ interfaceSounds: DEFAULT_UNIFIED_SETTINGS.interfaceSounds })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.interfaceSounds}
          onCheckedChange={(checked) => updateSettings({ interfaceSounds: Boolean(checked) })}
          aria-label={gt("Interface sounds")}
        />
      }
    />
  );
}

const SEND_SOUNDS = SendSound.literals;
const QUEUE_SOUNDS = QueueSound.literals;

const SEND_SOUND_LABELS = {
  press: "Press",
  air: "Air release",
  tube: "Pneumatic tube",
  bell: "Struck bell",
} as const satisfies Record<SendSound, string>;

function SendSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("send-sound")}
      description={gt(
        "What the send dial sounds like when a message goes straight to the agent. Press is the dial's own click; the others play instead of it.",
      )}
      resetAction={
        settings.sendSound !== DEFAULT_UNIFIED_SETTINGS.sendSound ? (
          <SettingResetButton
            ariaLabel={gt("Reset send sound to default")}
            onClick={() => updateSettings({ sendSound: DEFAULT_UNIFIED_SETTINGS.sendSound })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.sendSound}
          onValueChange={(value) => {
            const sound = SEND_SOUNDS.find((candidate) => candidate === value);
            if (!sound) return;
            updateSettings({ sendSound: sound });
            previewSendSound(sound);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Send sound")}>
            <SelectValue>{SEND_SOUND_LABELS[settings.sendSound]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {SEND_SOUNDS.map((sound) => (
              <SelectItem key={sound} hideIndicator value={sound}>
                {SEND_SOUND_LABELS[sound]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const QUEUE_SOUND_LABELS = {
  latch: "Latch",
  drop: "Drop in slot",
} as const satisfies Record<QueueSound, string>;

function QueueSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("queue-sound")}
      description={gt(
        "What the send dial plays, in place of its click, when the agent is busy and your message waits in the queue.",
      )}
      resetAction={
        settings.queueSound !== DEFAULT_UNIFIED_SETTINGS.queueSound ? (
          <SettingResetButton
            ariaLabel={gt("Reset queue sound to default")}
            onClick={() => updateSettings({ queueSound: DEFAULT_UNIFIED_SETTINGS.queueSound })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.queueSound}
          onValueChange={(value) => {
            const sound = QUEUE_SOUNDS.find((candidate) => candidate === value);
            if (!sound) return;
            updateSettings({ queueSound: sound });
            previewQueueSound(sound);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Queue sound")}>
            <SelectValue>{QUEUE_SOUND_LABELS[settings.queueSound]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {QUEUE_SOUNDS.map((sound) => (
              <SelectItem key={sound} hideIndicator value={sound}>
                {QUEUE_SOUND_LABELS[sound]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const SETTLE_SOUNDS = SettleSound.literals;

const SETTLE_SOUND_LABELS = {
  off: "Off",
  seat: "Seat",
  tick: "Tick (key down, key up)",
  press: "Press (machined)",
  pair: "Pair (rising clicks)",
  soft: "Soft (airy)",
  detent: "Detent (rotary)",
  whoosh: "Metal whoosh",
  filed: "Filed",
  stamp: "Stamp",
  resolve: "Resolve",
  switch: "Heavy switch",
  tap: "Glass tap",
} as const satisfies Record<SettleSound, string>;

function SettleSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("settle-sound")}
      description={gt(
        "What plays when you settle a thread, from the sidebar, a shortcut or the thread menu.",
      )}
      resetAction={
        settings.settleSound !== DEFAULT_UNIFIED_SETTINGS.settleSound ? (
          <SettingResetButton
            ariaLabel={gt("Reset settle sound to default")}
            onClick={() => updateSettings({ settleSound: DEFAULT_UNIFIED_SETTINGS.settleSound })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.settleSound}
          onValueChange={(value) => {
            const sound = SETTLE_SOUNDS.find((candidate) => candidate === value);
            if (!sound) return;
            updateSettings({ settleSound: sound });
            previewSettleSound(sound);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Settle sound")}>
            <SelectValue>{SETTLE_SOUND_LABELS[settings.settleSound]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {SETTLE_SOUNDS.map((sound) => (
              <SelectItem key={sound} hideIndicator value={sound}>
                {SETTLE_SOUND_LABELS[sound]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const DONE_SOUND_LABELS = {
  chime: "Chime",
  confirm: "Confirm",
  kalimba: "Kalimba",
  classic: "Classic",
} as const satisfies Record<DoneSound, string>;

const NEEDS_YOU_SOUND_LABELS = {
  knock: "Knock",
  nudge: "Nudge",
  pop: "Pop",
  classic: "Classic",
} as const satisfies Record<NeedsYouSound, string>;

function DoneSoundRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <ThreadAlertSoundRow
      searchId="done-sound"
      label={gt("Done sound")}
      description={gt(
        "What plays when a thread finishes, if Thread notifications in General include sound.",
      )}
      resetLabel={gt("Reset done sound to default")}
      value={settings.doneSound}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.doneSound}
      sounds={DoneSound.literals}
      labels={DONE_SOUND_LABELS}
      onChange={(doneSound) => {
        updateSettings({ doneSound });
        previewThreadAlertSound("completion", doneSound);
      }}
    />
  );
}

function NeedsYouSoundRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <ThreadAlertSoundRow
      searchId="needs-you-sound"
      label={gt("Needs-you sound")}
      description={gt(
        "What plays when a thread needs approval or input, fails or stalls, if Thread notifications include sound.",
      )}
      resetLabel={gt("Reset needs-you sound to default")}
      value={settings.needsYouSound}
      defaultValue={DEFAULT_UNIFIED_SETTINGS.needsYouSound}
      sounds={NeedsYouSound.literals}
      labels={NEEDS_YOU_SOUND_LABELS}
      onChange={(needsYouSound) => {
        updateSettings({ needsYouSound });
        previewThreadAlertSound("input", needsYouSound);
      }}
    />
  );
}

function ThreadAlertSoundRow<Sound extends string>({
  searchId,
  label,
  description,
  resetLabel,
  value,
  defaultValue,
  sounds,
  labels,
  onChange,
}: {
  searchId: "done-sound" | "needs-you-sound";
  label: string;
  description: string;
  resetLabel: string;
  value: Sound;
  defaultValue: Sound;
  sounds: ReadonlyArray<Sound>;
  labels: Record<Sound, string>;
  onChange: (sound: Sound) => void;
}) {
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsRow
      {...searchableSetting(searchId)}
      description={description}
      resetAction={
        value !== defaultValue ? (
          <SettingResetButton ariaLabel={resetLabel} onClick={() => onChange(defaultValue)} />
        ) : null
      }
      control={
        <Select
          value={value}
          onValueChange={(next) => {
            const sound = sounds.find((candidate) => candidate === next);
            if (sound) onChange(sound);
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={label}>
            <SelectValue>{labels[value]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {sounds.map((sound) => (
              <SelectItem key={sound} hideIndicator value={sound}>
                {labels[sound]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const SEND_MOTION_LABELS = {
  slide: "Slide",
  lift: "Lift",
  vacuum: "Vacuum",
  off: "Off",
} as const;

function SendMotionRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("send-motion")}
      description={gt(
        "Slide fades your message in as the thread scrolls it into place; Lift flies your message from the composer into the thread; Vacuum pulls it out of the composer. Off when your system asks for reduced motion.",
      )}
      resetAction={
        settings.sendMotion !== DEFAULT_UNIFIED_SETTINGS.sendMotion ? (
          <SettingResetButton
            ariaLabel={gt("Reset send motion to default")}
            onClick={() => updateSettings({ sendMotion: DEFAULT_UNIFIED_SETTINGS.sendMotion })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.sendMotion}
          onValueChange={(value) => {
            if (value === "slide" || value === "lift" || value === "vacuum" || value === "off") {
              updateSettings({ sendMotion: value });
            }
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Send motion")}>
            <SelectValue>{SEND_MOTION_LABELS[settings.sendMotion]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(["slide", "lift", "vacuum", "off"] as const).map((motion) => (
              <SelectItem key={motion} hideIndicator value={motion}>
                {SEND_MOTION_LABELS[motion]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function ComposerFinishRow() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const finish = resolveComposerFinish(settings.composerFinish);
  return (
    <SettingsRow
      {...searchableSetting("composer-finish")}
      description={gt("The composer's metal and screen, chosen apart from the app theme.")}
      resetAction={
        settings.composerFinish !== DEFAULT_UNIFIED_SETTINGS.composerFinish ? (
          <SettingResetButton
            ariaLabel={gt("Reset composer finish to default")}
            onClick={() =>
              updateSettings({ composerFinish: DEFAULT_UNIFIED_SETTINGS.composerFinish })
            }
          />
        ) : null
      }
      control={
        <Select
          value={finish.id}
          onValueChange={(value) => {
            if (typeof value === "string") updateSettings({ composerFinish: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt("Composer finish")}>
            <SelectValue>{m(finish.label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {COMPOSER_FINISHES.map((option) => (
              <SelectItem hideIndicator key={option.id} value={option.id}>
                {m(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function FontSettingsGroup() {
  return (
    <>
      <InterfaceFontRow />
      <ResponseFontRow />
      <PromptFontRow />
      <CodeFontRow />
      <TerminalFontRow />
    </>
  );
}

function SeparateFontsRow({
  checked,
  onCheckedChange,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  return (
    <SettingsRow
      {...searchableSetting("separate-fonts")}
      description={gt(
        "Set the prompt, code, and terminal fonts separately instead of one monospace font.",
      )}
      control={
        <Switch
          checked={checked}
          onCheckedChange={(next) => onCheckedChange(Boolean(next))}
          aria-label={gt("Separate fonts")}
        />
      }
    />
  );
}

function SimpleFontRows() {
  const gt = useGT();
  const settings = useScopedSettings();
  return (
    <>
      <InterfaceFontRow preview={<PromptFontPreview />} />
      <ResponseFontRow />
      <CodeFontRow
        title={gt("Monospace font")}
        resetLabel={gt("Reset monospace font to default")}
        description={gt("Code blocks, diffs, file previews, and the terminal.")}
        preview={
          <>
            <CodeFontPreview />
            <TerminalFontPreview
              family={resolveTerminalFontPreference({
                advanced: false,
                code: settings.fontFamilyCode,
                terminal: settings.fontFamilyTerminal,
              })}
              size={resolveTerminalFontSizePreference({
                advanced: false,
                code: settings.fontSizeCode,
                terminal: settings.fontSizeTerminal,
              })}
            />
          </>
        }
      />
    </>
  );
}

export function TypographySection() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [advanced, setAdvanced] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const inSearchResults = useInSettingsSearchResults();
  const searchTargetId = useSettingsSearchTargetId();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes the advanced typography flag to localStorage when a search target needs it
  useEffect(() => {
    if (searchTargetId !== null) revealSettingsSearchTarget(searchTargetId);
  }, [searchTargetId]);
  const showAdvanced =
    advanced ||
    inSearchResults ||
    (searchTargetId !== null && isAdvancedTypographyTarget(searchTargetId));
  return (
    <SettingsSection id="typography" title={gt("Typography")}>
      {showAdvanced ? <FontSettingsGroup /> : <SimpleFontRows />}
      <ThemeTypefaceRow />
      <WordWrapRow />
      <AdvancedSettings
        targetIds={[searchableSetting("separate-fonts").id, searchableSetting("font-smoothing").id]}
      >
        <SeparateFontsRow checked={showAdvanced} onCheckedChange={setAdvanced} />
        <FontSmoothingRow />
      </AdvancedSettings>
      <InterfaceSoundsRow />
      <SendSoundRow />
      <QueueSoundRow />
      <SettleSoundRow />
      <DoneSoundRow />
      <NeedsYouSoundRow />
      <SendMotionRow />
      <ComposerFinishRow />
    </SettingsSection>
  );
}

function FontFamilySettingsRow({
  id,
  title,
  resetLabel,
  description,
  defaultFamily,
  defaultValue,
  preview,
  value,
  onValueChange,
  onReset,
  requireMonospace = false,
  size,
}: {
  id?: string;
  title: string;
  resetLabel: string;
  description: string;
  defaultFamily: string;
  defaultValue: string;
  preview?: ReactNode;
  value: string;
  onValueChange: (value: string) => void;
  onReset: () => void;
  requireMonospace?: boolean;
  size?: {
    label: string;
    min: number;
    max: number;
    value: number;
    defaultValue: number;
    onChange: (v: number) => void;
  };
}) {
  const gt = useGT();
  const trimmed = value.trim();
  const [draft, setDraft] = useState(value);
  const [draftSettled, setDraftSettled] = useState(true);
  // Each pending commit remembers the value it was typed against, so one that outlives
  // an external change (hydration, reset, picker selection) drops its stale draft.
  const commitTimerRef = useRef<{ readonly id: number; readonly value: string } | null>(null);
  const cancelPendingCommit = () => {
    if (commitTimerRef.current !== null) window.clearTimeout(commitTimerRef.current.id);
    commitTimerRef.current = null;
  };
  // Bumped on every external value change, so a pending commit typed before one never lands,
  // even if the value has since changed back to what it was typed against.
  const [adopted, setAdopted] = useState({ value, generation: 0 });
  if (adopted.value !== value) {
    setAdopted({ value, generation: adopted.generation + 1 });
    setDraft(value);
    setDraftSettled(true);
  }
  const readAdoptedGeneration = useEffectEvent(() => adopted.generation);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending commit timer on unmount
  useEffect(
    () => () => {
      if (commitTimerRef.current !== null) window.clearTimeout(commitTimerRef.current.id);
    },
    [],
  );
  const acceptsFamily = (candidate: string) =>
    isFontFamilyAvailable(candidate) && (!requireMonospace || isMonospaceFamily(candidate));
  const commitDraft = (next: string) => {
    setDraftSettled(true);
    if (next.trim().length === 0 || acceptsFamily(next)) {
      onValueChange(next);
    }
  };
  const flushDraft = () => {
    const pending = commitTimerRef.current;
    cancelPendingCommit();
    if (pending !== null && pending.value === value) commitDraft(draft);
  };
  const draftTrimmed = draft.trim();
  const draftPending = draftSettled && draftTrimmed.length > 0 && draftTrimmed !== trimmed;
  const resetToDefault = () => {
    cancelPendingCommit();
    setDraft(defaultValue);
    setDraftSettled(true);
    onReset();
  };
  const resetAction =
    value !== defaultValue || (size !== undefined && size.value !== size.defaultValue) ? (
      <SettingResetButton ariaLabel={resetLabel} onClick={resetToDefault} />
    ) : null;
  const fontEnumeration = useFontEnumeration();
  const [inputFocused, setInputFocused] = useState(false);
  const familyControl =
    fontEnumeration.status === "granted" ? (
      <FontFamilyPicker
        ariaLabel={gt("{title} family", { title })}
        defaultFamily={defaultFamily}
        selectedFamily={trimmed}
        requireMonospace={requireMonospace}
        initialOpen={inputFocused}
        onSelect={onValueChange}
      />
    ) : (
      <Input
        size="sm"
        aria-label={gt("{title} family", { title })}
        aria-invalid={draftPending || undefined}
        autoCapitalize="off"
        autoComplete="off"
        className="min-w-0 flex-1"
        maxLength={200}
        onFocus={() => {
          setInputFocused(true);
          discoverInstalledFonts();
        }}
        onBlur={() => {
          setInputFocused(false);
          flushDraft();
        }}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setDraft(next);
          setDraftSettled(false);
          cancelPendingCommit();
          const typedAgainst = value;
          const typedInGeneration = adopted.generation;
          commitTimerRef.current = {
            id: window.setTimeout(() => {
              commitTimerRef.current = null;
              if (readAdoptedGeneration() === typedInGeneration) commitDraft(next);
            }, 400),
            value: typedAgainst,
          };
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") flushDraft();
          if (event.key === "Escape" && draft !== value) {
            // Discard uncommitted typing without closing the settings page,
            // which is what an unhandled Escape does.
            event.preventDefault();
            event.stopPropagation();
            cancelPendingCommit();
            setDraft(value);
            setDraftSettled(true);
          }
        }}
        placeholder={defaultFamily}
        spellCheck={false}
        value={draft}
      />
    );
  const control = (
    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto @min-[32rem]/settings-row:flex-nowrap">
      <div className="min-w-36 flex-1 sm:w-44 sm:flex-none">{familyControl}</div>
      {size !== undefined ? (
        <Select
          value={String(size.value)}
          onValueChange={(next) => {
            if (typeof next !== "string") return;
            const parsed = Number(next);
            if (Number.isInteger(parsed) && parsed >= size.min && parsed <= size.max) {
              size.onChange(parsed);
            }
          }}
        >
          <SelectTrigger size="sm" className="w-22 shrink-0" aria-label={size.label}>
            <SelectValue>{size.value} px</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Array.from({ length: size.max - size.min + 1 }, (_, index) => size.min + index).map(
              (px) => (
                <SelectItem hideIndicator key={px} value={String(px)}>
                  {px} px
                </SelectItem>
              ),
            )}
          </SelectPopup>
        </Select>
      ) : null}
    </div>
  );
  return (
    <SettingsRow
      {...(id !== undefined ? { id } : {})}
      title={title}
      description={description}
      resetAction={resetAction}
      control={control}
    >
      {preview}
    </SettingsRow>
  );
}
