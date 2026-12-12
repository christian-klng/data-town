import { PasswordInput, Stack } from "@mantine/core";
import { PASSWORD_MIN_LENGTH } from "../api";

/** Neues Passwort mit Wiederholung. Liefert eine Meldung, solange etwas nicht passt. */
export function passwordFieldsProblem(password: string, repeat: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return `Mindestens ${PASSWORD_MIN_LENGTH} Zeichen.`;
  if (password !== repeat) return "Die beiden Eingaben stimmen nicht überein.";
  return null;
}

export function PasswordFields({
  password,
  repeat,
  onPassword,
  onRepeat,
  label = "Neues Passwort",
}: {
  password: string;
  repeat: string;
  onPassword: (value: string) => void;
  onRepeat: (value: string) => void;
  label?: string;
}) {
  const tooShort = password.length > 0 && password.length < PASSWORD_MIN_LENGTH;
  const mismatch = repeat.length > 0 && repeat !== password;
  return (
    <Stack gap="sm">
      <PasswordInput
        label={label}
        description={`Mindestens ${PASSWORD_MIN_LENGTH} Zeichen. Ein Satz aus mehreren Wörtern ist sicher und gut zu merken.`}
        autoComplete="new-password"
        required
        value={password}
        error={tooShort ? `Noch ${PASSWORD_MIN_LENGTH - password.length} Zeichen` : undefined}
        onChange={(e) => onPassword(e.currentTarget.value)}
      />
      <PasswordInput
        label="Passwort wiederholen"
        autoComplete="new-password"
        required
        value={repeat}
        error={mismatch ? "Stimmt nicht überein" : undefined}
        onChange={(e) => onRepeat(e.currentTarget.value)}
      />
    </Stack>
  );
}
