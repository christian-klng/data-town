import { Alert, Button, Group, Loader, Radio, Stack, Text, Title } from "@mantine/core";
import { IconPlugConnected } from "@tabler/icons-react";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type Me } from "../api";
import { queryParam } from "../router";
import { Logo } from "../shell";

interface ConsentRequest {
  /** domain: nur bei Clients mit Client-Dokument (CIMD), dann geprüft; localRedirect: Rückkehr an diesen Rechner. */
  client: { name: string | null; redirectHost: string; domain: string | null; localRedirect: boolean };
  mcp: { id: string; name: string; templateLabel?: string } | null;
  mcps: { id: string; name: string }[];
  user: { email: string; displayName: string | null };
  problem: string | null;
}

export function CardPage({ children }: { children: ReactNode }) {
  return (
    <div className="dt-card-page">
      <div className="dt-card">
        <Logo style={{ padding: 0, marginBottom: 18 }} />
        {children}
      </div>
    </div>
  );
}

/** Zustimmung, wenn ein KI-Werkzeug (z.B. Claude) sich mit einem MCP verbinden will. */
export function ConsentPage({ me }: { me: Me }) {
  const id = queryParam("anfrage");
  const [request, setRequest] = useState<ConsentRequest | null>(null);
  const [error, setError] = useState<string | null>(id ? null : "Die Anfrage fehlt. Bitte im KI-Werkzeug neu verbinden.");
  const [mcpId, setMcpId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!id) return;
    api
      .get<ConsentRequest>(`/api/oauth/requests/${encodeURIComponent(id)}`)
      .then((data) => {
        setRequest(data);
        setMcpId(data.mcp?.id ?? (data.mcps.length === 1 ? data.mcps[0]!.id : null));
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : String(err)));
  }, [id]);

  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const { redirectTo } = await api.post<{ redirectTo: string }>(`/api/oauth/requests/${encodeURIComponent(id!)}/decision`, {
        approve,
        ...(approve && mcpId ? { mcpId } : {}),
      });
      window.location.href = redirectTo;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
      setBusy(false);
    }
  };

  const clientName = request?.client.name || "Ein KI-Werkzeug";
  const account = me.user.displayName || me.user.email;

  return (
    <CardPage>
      {!request && !error && <Loader />}
      {error && !request && (
        <Alert color="red" title="Verbinden nicht möglich">
          {error}
        </Alert>
      )}
      {request && (
        <Stack gap="md">
          <Group gap="sm" wrap="nowrap">
            <span className="dt-icon-tile" aria-hidden="true">
              <IconPlugConnected size={16} />
            </span>
            <Title order={3}>{clientName} möchte sich verbinden</Title>
          </Group>
          <div className="dt-props">
            <span className="label">Werkzeug</span>
            <span>{clientName}</span>
            <span className="label">Herkunft</span>
            {request.client.domain ? (
              <span>
                <b style={{ fontFamily: "ui-monospace, monospace" }}>{request.client.domain}</b>
                <Text span size="xs" c="dimmed">
                  {" "}
                  · geprüft
                </Text>
              </span>
            ) : (
              <Text span size="sm" c="dimmed">
                nicht geprüft (Angabe des Werkzeugs)
              </Text>
            )}
            <span className="label">Rückkehr an</span>
            <span style={{ fontFamily: "ui-monospace, monospace", fontSize: 12 }}>{request.client.redirectHost}</span>
            <span className="label">Ihr Konto</span>
            <span>{account}</span>
            {request.mcp && (
              <>
                <span className="label">MCP</span>
                <span>{request.mcp.name}</span>
              </>
            )}
          </div>
          {request.client.domain && request.client.localRedirect && !request.problem && (
            <Alert color="orange">
              Die Anmeldung kehrt an diesen Rechner zurück (localhost). Die Angabe „{request.client.domain}“ beweist dann nicht, dass wirklich dieses
              Werkzeug anfragt. Nur erlauben, wenn Sie die Verbindung gerade selbst gestartet haben.
            </Alert>
          )}
          {request.problem ? (
            <Alert color="orange">{request.problem}</Alert>
          ) : (
            <>
              {!request.mcp && request.mcps.length > 1 && (
                <Radio.Group label="Über welchen MCP?" value={mcpId} onChange={setMcpId}>
                  <Stack gap={6} mt={6}>
                    {request.mcps.map((mcp) => (
                      <Radio key={mcp.id} value={mcp.id} label={mcp.name} />
                    ))}
                  </Stack>
                </Radio.Group>
              )}
              <Text size="sm" c="dimmed">
                Das Werkzeug darf dann alles lesen, was Ihr MCP freigibt, und zwar in Ihrem Namen. Jeder Zugriff wird protokolliert. Sie können die Verbindung jederzeit
                unter „Stadtplan“ trennen.
              </Text>
            </>
          )}
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={() => decide(false)} disabled={busy}>
              Ablehnen
            </Button>
            {!request.problem && (
              <Button onClick={() => decide(true)} loading={busy} disabled={!mcpId}>
                Erlauben
              </Button>
            )}
          </Group>
        </Stack>
      )}
    </CardPage>
  );
}

const ERRORS: Record<string, string> = {
  client: "Das KI-Werkzeug ist hier nicht bekannt. Bitte die Verbindung im Werkzeug entfernen und neu anlegen.",
  client_metadata:
    "Die Angaben des KI-Werkzeugs konnten nicht geladen oder geprüft werden. Bitte später erneut verbinden oder den Anbieter des Werkzeugs fragen.",
  redirect_uri: "Die Rückkehradresse des KI-Werkzeugs passt nicht zu seiner Anmeldung. Aus Sicherheitsgründen wurde abgebrochen.",
};

export function OAuthErrorPage() {
  const reason = queryParam("grund") ?? "";
  return (
    <CardPage>
      <Alert color="red" title="Verbinden nicht möglich">
        {ERRORS[reason] ?? "Die Anfrage des KI-Werkzeugs ist ungültig. Bitte im Werkzeug neu verbinden."}
      </Alert>
    </CardPage>
  );
}
