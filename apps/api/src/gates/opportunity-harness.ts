import { join } from "node:path";
import { AgentService, loadPlaybooks } from "@ae/agent-runner";
import {
  type InfraConfig,
  loadDecisionsConfig,
  loadInfraConfig,
  loadMarketPacksConfig,
  rawOpportunity1,
} from "@ae/config";
import { allocateForTest, decide, KeyRing, openContractCard, syncDecisions } from "@ae/infra";
import { NODE_FAKE_HANDLERS } from "@ae/nodes";
import { seedCompany } from "@ae/nodes/evals";
import { compileOpportunity } from "@ae/opportunity";
import {
  type BatchModelPort,
  FakeBatchModel,
  FakeEmailSender,
  FakeInbox,
  FakeKeyStore,
  FakeModel,
} from "@ae/ports";
import type { DecisionRow, Storage } from "@ae/storage";
import { openSqliteStorage } from "@ae/storage/sqlite";

/**
 * A local world for opportunity #1 on the hosted graph (v4 Phase 4b): the agent service with the
 * compiled-graph path on, fake model, batch and email, and a fake clock. Shared by the runtime and
 * sales-link tests and their gates.
 */
const root = join(import.meta.dirname, "../../../..");
const word = (i: number) => String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26));
export const entity = (i: number) => String(41_000_000 + i);

export interface Harness {
  storage: Storage;
  service: AgentService;
  email: FakeEmailSender;
  /** Replies the next tick picks up (the mailbox path). */
  inbox: FakeInbox;
  clock: { t: number };
  /** Moves the clock past every sleep (batch waits) and wakes the workflows until nothing is due. */
  drain(): Promise<void>;
  /** Archie signs opportunity #1 on its card (the one recorded-approval path). */
  sign(): Promise<void>;
  seed(i: number, o?: { email?: string | null; year?: number }): Promise<void>;
  card(taskId: string): Promise<DecisionRow | null>;
  dd: Parameters<typeof decide>[0];
}

export async function opportunityHarness(
  o: {
    batch?: BatchModelPort;
    /** Opportunity #1's raw config to sign and run (default: the repo's, prices unset). */
    raw?: Record<string, unknown>;
    /** Rows are simulator rows (default). The sales wire test needs real (test-mode) rows. */
    synthetic?: boolean;
    /** Approve seeded companies into the signed opportunity (default true; the hard-gate test: false). */
    allocate?: boolean;
  } = {},
): Promise<Harness> {
  const raw = o.raw ?? rawOpportunity1();
  const synthetic = o.synthetic ?? true;
  const storage = await openSqliteStorage(":memory:");
  const infra: InfraConfig = structuredClone(loadInfraConfig());
  infra.sender.from_email = "hello@sender.example";
  infra.sender.legal.company_number = "12345678";
  infra.sender.legal.registered_office = "1 Test Street, Manchester";
  const clock = { t: Date.now() };
  const now = () => new Date(clock.t);
  const keys = new FakeKeyStore();
  await keys.put("SMARTLEAD_API_KEY", "smartlead-test-key-0123456789");
  const email = new FakeEmailSender();
  const inbox = new FakeInbox();
  const service = new AgentService({
    storage,
    infra,
    playbooks: await loadPlaybooks(join(root, "playbooks")),
    graphEngine: { enabled: true },
    opportunityGraph: { enabled: true, raw },
    keys: new KeyRing(keys, storage),
    // The v4 core nodes' batched calls (brief, write, verify) answered by their fakes.
    batch: o.batch ?? new FakeBatchModel(new FakeModel(NODE_FAKE_HANDLERS)),
    email,
    inbox,
    now,
    synthetic,
  });
  const dd = {
    storage,
    cfg: infra,
    dcfg: loadDecisionsConfig(),
    now,
    decideTask: (
      id: string,
      x: "approve" | "edit" | "reject",
      t: string | null,
      o?: { defaulted?: boolean },
    ) => service.decide(id, x, t, o),
  };
  // Since outbound Phase 3 a business is sent to only inside an approved campaign allocation
  // (PLAN-outbound.md §7): every seeded company joins the signed opportunity through a real
  // outbound_plan decision, once the opportunity is signed (never before: a plan doesn't sign it).
  const cfg = raw as { opportunity_id: string; version: number };
  const seeded: string[] = [];
  let signed = false;
  const allocate = async (ids: string[]) => {
    if (!signed || !ids.length || o.allocate === false) return;
    await allocateForTest(storage, infra, ids, {
      target: { opportunity_id: cfg.opportunity_id, version: cfg.version },
      synthetic,
    });
  };
  const drain = async () => {
    for (let i = 0; i < 200; i++) {
      clock.t += 31 * 60_000;
      await service.processGraphJobs();
      if ((await service.workflows.tick()) === 0) break;
    }
  };
  return {
    storage,
    service,
    email,
    inbox,
    clock,
    drain,
    dd,
    async sign() {
      const r = await compileOpportunity(raw, {
        library: await service.nodeLibrary(),
        policy: service.graphDeps.policy,
        infra,
        packs: loadMarketPacksConfig(),
        purpose: "dry_run",
      });
      const card = await openContractCard(storage, loadDecisionsConfig(), r, { synthetic });
      await decide(dd, card.id, "sign", "archie");
      signed = true;
      await allocate(seeded.splice(0));
    },
    async seed(i, o = {}) {
      if (signed) await allocate([entity(i)]);
      else seeded.push(entity(i));
      await seedCompany(storage, entity(i), `HOSTED ${word(i)} SERVICES LTD`, {
        incorporation_date: "2012-03-01",
        company_type: "ltd",
        website_found: true,
        website_url: `hosted${i}.example`, // the website ingest stores the bare domain
        website_copyright_year: o.year ?? 2016,
        website_mobile_ready: false,
        ...(o.email === null ? {} : { contact_email: o.email ?? `info@hosted${i}.example` }),
      });
    },
    async card(taskId) {
      await syncDecisions(dd);
      return storage.decisions.openFor("opportunity_draft", `task:${taskId}`);
    },
  };
}
