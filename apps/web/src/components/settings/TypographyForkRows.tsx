import {
  DEFAULT_UNIFIED_SETTINGS,
  DoneSound,
  NeedsYouSound,
  QueueSound,
  SendSound,
  SettleSound,
} from "@t3tools/contracts/settings";
import { COMPOSER_FINISHES, resolveComposerFinish } from "~/lib/composerFinish";
import { previewQueueSound, previewSendSound, previewSettleSound } from "~/lib/interfaceSounds";
import { previewThreadAlertSound } from "~/lib/threadAlertSounds";
import { useGT, useMessages } from "gt-react";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ThemeTypefaceRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("theme-typeface")}
      description={gt`A theme that has its own typeface sets the interface and prompt font, over the ones chosen here. Replies keep their font.`}
      resetAction={
        settings.themeTypeface !== DEFAULT_UNIFIED_SETTINGS.themeTypeface ? (
          <SettingResetButton
            ariaLabel={gt`Reset theme typeface to default`}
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
          aria-label={gt`Let themes set the typeface`}
        />
      }
    />
  );
}

export function InterfaceSoundsRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("interface-sounds")}
      description={gt`Play a click when you press the composer's controls and a tick as you pass sidebar items.`}
      resetAction={
        settings.interfaceSounds !== DEFAULT_UNIFIED_SETTINGS.interfaceSounds ? (
          <SettingResetButton
            ariaLabel={gt`Reset interface sounds to default`}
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
          aria-label={gt`Interface sounds`}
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

export function SendSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("send-sound")}
      description={gt`What the send dial sounds like when a message goes straight to the agent. Press is the dial's own click; the others play instead of it.`}
      resetAction={
        settings.sendSound !== DEFAULT_UNIFIED_SETTINGS.sendSound ? (
          <SettingResetButton
            ariaLabel={gt`Reset send sound to default`}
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
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Send sound`}>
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

export function QueueSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("queue-sound")}
      description={gt`What the send dial plays, in place of its click, when the agent is busy and your message waits in the queue.`}
      resetAction={
        settings.queueSound !== DEFAULT_UNIFIED_SETTINGS.queueSound ? (
          <SettingResetButton
            ariaLabel={gt`Reset queue sound to default`}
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
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Queue sound`}>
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

export function SettleSoundRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  if (!settings.interfaceSounds) return null;
  return (
    <SettingsRow
      {...searchableSetting("settle-sound")}
      description={gt`What plays when you settle a thread, from the sidebar, a shortcut or the thread menu.`}
      resetAction={
        settings.settleSound !== DEFAULT_UNIFIED_SETTINGS.settleSound ? (
          <SettingResetButton
            ariaLabel={gt`Reset settle sound to default`}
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
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Settle sound`}>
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

export function DoneSoundRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <ThreadAlertSoundRow
      searchId="done-sound"
      label={gt`Done sound`}
      description={gt`What plays when a thread finishes, if Thread notifications in General include sound.`}
      resetLabel={gt`Reset done sound to default`}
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

export function NeedsYouSoundRow() {
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <ThreadAlertSoundRow
      searchId="needs-you-sound"
      label={gt`Needs-you sound`}
      description={gt`What plays when a thread needs approval or input, fails or stalls, if Thread notifications include sound.`}
      resetLabel={gt`Reset needs-you sound to default`}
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

export function SendMotionRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("send-motion")}
      description={gt`Slide fades your message in as the thread scrolls it into place; Lift flies your message from the composer into the thread; Vacuum pulls it out of the composer. Off when your system asks for reduced motion.`}
      resetAction={
        settings.sendMotion !== DEFAULT_UNIFIED_SETTINGS.sendMotion ? (
          <SettingResetButton
            ariaLabel={gt`Reset send motion to default`}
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
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Send motion`}>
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

export function ComposerFinishRow() {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const finish = resolveComposerFinish(settings.composerFinish);
  return (
    <SettingsRow
      {...searchableSetting("composer-finish")}
      description={gt`The composer's metal and screen, chosen apart from the app theme.`}
      resetAction={
        settings.composerFinish !== DEFAULT_UNIFIED_SETTINGS.composerFinish ? (
          <SettingResetButton
            ariaLabel={gt`Reset composer finish to default`}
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
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={gt`Composer finish`}>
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
