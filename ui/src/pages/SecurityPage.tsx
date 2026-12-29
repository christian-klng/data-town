import { Alert, Anchor, Badge, Button, Center, Group, Loader, Modal, Progress, Radio, Stack, Text, Textarea } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconCircleCheck, IconCircleDashed, IconCircleX, IconInfoCircle } from "@tabler/icons-react";
import { useCallback, useEffect, useState } from "react";
import {
  SECURITY_ANSWER_VALUES,
  SECURITY_GROUP_LABELS,
  SECURITY_QUESTIONS,
  type CheckStatus,
  type SecurityAnswer,
  type SecurityAnswerValue,
  type SecurityCheck,
  type SecurityGroup,
  type SecurityOverview,
  type SecurityQuestion,
} from "../../../src/shared/security";
import { api, ApiError, formatDateTime, type Me } from "../api";
import { InfoLabel } from "../city/parts";
import { navigate } from "../router";
import { useCity } from "../shell";
import { AccessReviewModal } from "./AccessReviewModal";

/**
 * Sicherheits-Übersicht (KONZEPT.md, Abschnitt 17). Oben steht, was Data Town selbst misst, darunter die Selbstauskunft
 * aus dem Quiz. Beides sieht bewusst verschieden aus: Eine Selbstauskunft ist kein Messwert.
 */

const STATUS: Record<CheckStatus, { label: string; color: string; icon: typeof IconCircleCheck }> = {
  ok: { label: "in Ordnung", color: "var(--mantine-color-green-7)", icon: IconCircleCheck },
  info: { label: "ohne Bewertung", color: "var(--dt-faint)", icon: IconInfoCircle },
  attention: { label: "prüfen", color: "var(--mantine-color-yellow-7)", icon: IconAlertTriangle },
  problem: { label: "Problem", color: "var(--mantine-color-red-6)", icon: IconCircleX },
};

const ANSWER_COLORS: Record<SecurityAnswerValue, string> = { yes: "green", partly: "yellow", no: "red" };
const ANSWER_LABELS: Record<SecurityAnswerValue, string> = { yes: "erfüllt", partly: "teilweise", no: "nicht erfüllt" };
const GROUPS = Object.keys(SECURITY_GROUP_LABELS) as SecurityGroup[];

export function SecurityPage({ me }: { me: Me }) {
  const canEdit = me.user.role === "admin";
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Fragen dieses Durchgangs, beim Öffnen festgelegt. */
  const [quiz, setQuiz] = useState<SecurityQuestion[] | null>(null);

  const [reviewing, setReviewing] = useState(false);
  const { reload: reloadCity } = useCity();

  const load = useCallback(async () => {
    try {
      setOverview(await api.get<SecurityOverview>("/api/security"));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error) return <Alert color="red">{error}</Alert>;
  if (!overview) {
    return (
      <Center py="xl">
        <Loader />
      </Center>
    );
  }

  const answers = new Map(overview.answers.map((answer) => [answer.question, answer]));
  const open = SECURITY_QUESTIONS.filter((question) => isOpen(answers.get(question.id)));
  const checksWith = (status: CheckStatus) => overview.checks.filter((check) => check.status === status).length;

  return (
    <Stack gap="xl">
      <section>
        <Group justify="space-between" mb="sm">
          <h2 className="dt-sec-title">
            <InfoLabel info="Das misst Data Town selbst, jetzt gerade und nur aus eigenen Daten.">Automatisch geprüft</InfoLabel>
          </h2>
          <Group gap="md">
            {(["problem", "attention", "ok", "info"] as const).map((status) =>
              checksWith(status) ? (
                <Group key={status} gap={4}>
                  <StatusIcon status={status} />
                  <Text size="sm">
                    {checksWith(status)} {status === "problem" && checksWith(status) > 1 ? "Probleme" : STATUS[status].label}
                  </Text>
                </Group>
              ) : null,
            )}
          </Group>
        </Group>
        <div className="dt-sec-grid">
          {overview.checks.map((check) => (
            <CheckCard
              key={check.id}
              check={check}
              answers={answers}
              isAdmin={canEdit}
              onReview={canEdit && check.id === "access-review" ? () => setReviewing(true) : undefined}
            />
          ))}
        </div>
      </section>

      <section id="selbstauskunft">
        <Group justify="space-between" mb="sm">
          <h2 className="dt-sec-title">
            <InfoLabel info="Das kann Data Town nicht messen. Ein Admin bestätigt es im Quiz, mit Name und Datum. Eine Antwort gilt 12 Monate, danach ist die Frage wieder offen.">
              Selbst bestätigt
            </InfoLabel>
          </h2>
          <Group gap="md">
            <Text size="sm">
              {SECURITY_QUESTIONS.length - open.length} von {SECURITY_QUESTIONS.length} beantwortet
            </Text>
            {canEdit && open.length > 0 && (
              <Button size="compact-md" onClick={() => setQuiz(open)}>
                {open.length === SECURITY_QUESTIONS.length ? "Quiz starten" : `${open.length} offene beantworten`}
              </Button>
            )}
          </Group>
        </Group>
        <Stack gap="lg">
          {GROUPS.map((group) => (
            <div key={group}>
              <div className="dt-section-label">
                {group === "operation" && overview.managed ? (
                  <InfoLabel info="Betreute Instanz: Diese Fragen beantwortet der Betreiber. Tragen Sie hier seine Auskunft ein.">{SECURITY_GROUP_LABELS[group]} (Auskunft des Betreibers)</InfoLabel>
                ) : (
                  SECURITY_GROUP_LABELS[group]
                )}
              </div>
              <div className="dt-sec-questions">
                {SECURITY_QUESTIONS.filter((question) => question.group === group).map((question) => (
                  <QuestionRow key={question.id} question={question} answer={answers.get(question.id)} onEdit={canEdit ? () => setQuiz([question]) : undefined} />
                ))}
              </div>
            </div>
          ))}
        </Stack>
      </section>

      {quiz && (
        <QuizModal
          questions={quiz}
          answers={answers}
          onSaved={(next) => {
            setOverview((current) => current && { ...current, answers: next });
            // Die Erinnerung in der Navigation kann sich erledigt haben.
            void reloadCity();
          }}
          onClose={() => setQuiz(null)}
        />
      )}
      {reviewing && (
        <AccessReviewModal
          onSaved={() => {
            setReviewing(false);
            void Promise.all([load(), reloadCity()]);
          }}
          onClose={() => setReviewing(false)}
        />
      )}
    </Stack>
  );
}

function isOpen(answer: SecurityAnswer | undefined): boolean {
  return !answer || answer.expired;
}

function formatDay(value: string): string {
  return new Date(value).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function StatusIcon({ status, size = 16 }: { status: CheckStatus; size?: number }) {
  const { icon: Icon, color, label } = STATUS[status];
  return <Icon size={size} color={color} aria-label={label} role="img" style={{ flexShrink: 0 }} />;
}

function CheckCard({ check, answers, isAdmin, onReview }: { check: SecurityCheck; answers: Map<string, SecurityAnswer>; isAdmin: boolean; onReview?: () => void }) {
  // Die Seite „Nutzer“ gibt es nur für Admins.
  const link = check.link && (isAdmin || !check.link.startsWith("/admin/")) ? check.link : null;
  return (
    <div className="dt-sec-card" data-status={check.status}>
      <Group gap={8} wrap="nowrap">
        <StatusIcon status={check.status} size={18} />
        <Text fw={600} style={{ flex: 1 }} component="div">
          <InfoLabel info={check.info}>{check.label}</InfoLabel>
        </Text>
        {link && (
          <Anchor
            size="xs"
            href={link}
            aria-label={`${check.label} ansehen`}
            onClick={(event) => {
              event.preventDefault();
              navigate(link);
            }}
          >
            Ansehen
          </Anchor>
        )}
      </Group>
      <ul className="dt-sec-facts">
        {check.facts.map((fact) => (
          <li key={fact.text}>
            <StatusIcon status={fact.status} size={13} />
            <span>{fact.text}</span>
          </li>
        ))}
      </ul>
      {onReview && (
        <Button size="compact-sm" variant="default" style={{ alignSelf: "flex-start" }} onClick={onReview}>
          Zugriffe prüfen
        </Button>
      )}
      {check.questions.length > 0 && (
        <Group gap={6} mt="auto">
          {SECURITY_QUESTIONS.filter((question) => check.questions.includes(question.number)).map((question) => {
            const answer = answers.get(question.id);
            return (
              <Badge key={question.id} variant="outline" color={isOpen(answer) ? "gray" : ANSWER_COLORS[answer!.answer]} size="sm" tt="none" fw={500}>
                Frage {question.number}: {isOpen(answer) ? "offen" : ANSWER_LABELS[answer!.answer]}
              </Badge>
            );
          })}
        </Group>
      )}
    </div>
  );
}

function QuestionRow({ question, answer, onEdit }: { question: SecurityQuestion; answer: SecurityAnswer | undefined; onEdit?: () => void }) {
  const open = isOpen(answer);
  return (
    <div className="dt-sec-question">
      <span className="dt-sec-number">{question.number}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Text size="sm" fw={500} component="div">
          <InfoLabel info={question.info}>{question.text}</InfoLabel>
        </Text>
        {answer && (
          <Text size="sm" c={open ? "dimmed" : undefined}>
            {question.answers[answer.answer]}
            {answer.note && <span style={{ color: "var(--dt-muted)" }}> · {answer.note}</span>}
          </Text>
        )}
        {answer && (
          <Text size="xs" c="dimmed">
            {answer.answeredBy}, {formatDateTime(answer.answeredAt)} · {open ? "abgelaufen am" : "gilt bis"} {formatDay(answer.validUntil)}
          </Text>
        )}
      </div>
      {open ? (
        <Badge variant="outline" color="gray" size="sm" tt="none" fw={500} leftSection={<IconCircleDashed size={11} />}>
          {answer ? "abgelaufen" : "offen"}
        </Badge>
      ) : (
        <Badge variant="outline" color={ANSWER_COLORS[answer!.answer]} size="sm" tt="none" fw={500}>
          {ANSWER_LABELS[answer!.answer]}
        </Badge>
      )}
      {onEdit && (
        <Button size="compact-sm" variant="default" onClick={onEdit} aria-label={`Frage ${question.number} ${open ? "beantworten" : "ändern"}`}>
          {open ? "Beantworten" : "Ändern"}
        </Button>
      )}
    </div>
  );
}

function QuizModal(props: {
  questions: SecurityQuestion[];
  answers: Map<string, SecurityAnswer>;
  onSaved: (answers: SecurityAnswer[]) => void;
  onClose: () => void;
}) {
  const { questions, answers, onSaved, onClose } = props;
  const [index, setIndex] = useState(0);
  const [value, setValue] = useState<SecurityAnswerValue | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const question = questions[index]!;
  const last = index === questions.length - 1;
  const noteMissing = Boolean(question.noteRequired) && value !== null && value !== "no" && !note.trim();

  // Beim Wechsel der Frage die bisherige Antwort vorlegen. Eine abgelaufene muss man neu wählen, nur die Notiz bleibt.
  useEffect(() => {
    const previous = answers.get(question.id);
    setValue(previous && !previous.expired ? previous.answer : null);
    setNote(previous?.note ?? "");
    setError(null);
  }, [question.id]);

  const next = () => (last ? onClose() : setIndex(index + 1));

  return (
    <Modal opened onClose={onClose} title={questions.length > 1 ? `Frage ${index + 1} von ${questions.length}` : `Frage ${question.number}`} size="lg">
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError(null);
          try {
            const result = await api.post<{ answers: SecurityAnswer[] }>("/api/admin/security/answers", { question: question.id, answer: value, note: note.trim() });
            onSaved(result.answers);
            if (last) notifications.show({ color: "brand", message: questions.length > 1 ? "Quiz abgeschlossen." : "Antwort gespeichert." });
            next();
          } catch (err) {
            setError(err instanceof ApiError ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Stack>
          {questions.length > 1 && <Progress value={(index / questions.length) * 100} size="sm" aria-label="Fortschritt" />}
          <Radio.Group
            key={question.id}
            label={
              <Text fw={600} component="span">
                <InfoLabel info={question.info}>{question.text}</InfoLabel>
              </Text>
            }
            value={value}
            onChange={(next) => setValue(next as SecurityAnswerValue)}
          >
            <Stack gap={8} mt="sm">
              {SECURITY_ANSWER_VALUES.map((option) => (
                <Radio.Card key={option} value={option} className="dt-sec-option">
                  <Group gap="sm" wrap="nowrap">
                    <Radio.Indicator />
                    <Text size="sm">{question.answers[option]}</Text>
                  </Group>
                </Radio.Card>
              ))}
            </Stack>
          </Radio.Group>
          <Textarea
            label={question.noteLabel}
            withAsterisk={question.noteRequired && value !== "no"}
            autosize
            minRows={2}
            maxLength={500}
            value={note}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="space-between">
            {index > 0 ? (
              <Button variant="subtle" onClick={() => setIndex(index - 1)} disabled={busy}>
                Zurück
              </Button>
            ) : (
              <span />
            )}
            <Group gap="sm">
              <Button variant="subtle" onClick={next} disabled={busy}>
                {questions.length > 1 ? "Überspringen" : "Abbrechen"}
              </Button>
              <Button type="submit" loading={busy} disabled={!value || noteMissing}>
                {last ? "Speichern" : "Speichern und weiter"}
              </Button>
            </Group>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}
