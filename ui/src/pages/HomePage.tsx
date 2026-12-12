import { Alert, Card, List, Stack, Text, Title } from "@mantine/core";
import type { Me } from "../api";

export function HomePage({ me }: { me: Me }) {
  const name = me.user.displayName || me.user.email || "";
  return (
    <Stack maw={760}>
      <Title order={2}>Willkommen{name ? `, ${name}` : ""}</Title>
      <Text>
        Sie sind als <b>{me.user.roleLabel}</b> angemeldet
        {me.mfa ? " (mit zweitem Faktor)." : "."}
      </Text>
      {!me.user.totpEnabled && (
        <Alert variant="light" color="yellow" title="Tipp: zweiter Faktor">
          Schützen Sie Ihr Konto zusätzlich mit einer Authenticator-App. Das geht unter „Mein Konto“.
        </Alert>
      )}
      {me.user.role === "admin" && (
        <Card withBorder>
          <Title order={4} mb="xs">
            Als Admin können Sie
          </Title>
          <List size="sm">
            <List.Item>unter „Nutzer“ Personen anlegen, Rollen vergeben, Konten zurücksetzen und Zugänge deaktivieren,</List.Item>
            <List.Item>unter „Protokoll“ alle Anmeldungen und Änderungen nachvollziehen.</List.Item>
          </List>
        </Card>
      )}
      {me.user.role === "pruefer" && (
        <Card withBorder>
          <Text size="sm">
            Als Prüfer sehen Sie unter „Protokoll“ alle Anmeldungen und Änderungen durch Admins. Ändern können Sie
            nichts.
          </Text>
        </Card>
      )}
      <Alert variant="light" title="Meine MCPs">
        Hier erscheinen bald Ihre MCP-Zugänge für KI-Werkzeuge wie Claude oder ChatGPT. Die Datenquellen und Rechte
        kommen in den nächsten Ausbaustufen.
      </Alert>
    </Stack>
  );
}
