/**
 * Pages by Project Type (contexts/PermissionsContext) reads its cached copy
 * and asks the server at the same time. The server's answer is the newer one:
 * a cache read that finishes after it must not put the older copy back (an
 * admin's "Chiller log on at JoulePays" would flip off again until the next
 * foreground). `projectTypePagesReady` keeps meaning "the saved settings are in".
 */
import React from "react";
import renderer, { act } from "react-test-renderer";

/** A promise this test settles by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let mockCacheRead = deferred<string | null>();
const mockApiFetch = jest.fn();

jest.mock("@react-native-async-storage/async-storage", () => ({
  __esModule: true,
  default: {
    getItem: jest.fn((key: string) => (key === "project-type-pages:v1" ? mockCacheRead.promise : Promise.resolve(null))),
    setItem: jest.fn(async () => {}),
  },
}));
jest.mock("@/utils/apiHelper", () => ({ apiFetch: (...args: any[]) => mockApiFetch(...args) }));
jest.mock("@/constants/api", () => ({ API_BASE_URL: "https://api.test" }));
jest.mock("@/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
// An admin skips the role permissions request, so only the pages request is out.
jest.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ token: "t", user: { user_id: "u1", id: "u1", role: "admin" } }),
}));

import { PermissionsProvider, usePermissions } from "../contexts/PermissionsContext";

const matrix = (chillerAtJoulePays: boolean) => ({ joulepays: { site_logs_chiller: chillerAtJoulePays } });
const answer = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body });

let seen: { chiller: boolean; ready: boolean } = { chiller: false, ready: false };
const report = (next: typeof seen) => {
  seen = next;
};
function Probe({ onValue }: { onValue: (v: typeof seen) => void }) {
  const { projectTypePages, projectTypePagesReady } = usePermissions();
  const chiller = projectTypePages.joulepays.site_logs_chiller;
  React.useEffect(() => {
    onValue({ chiller, ready: projectTypePagesReady });
  }, [onValue, chiller, projectTypePagesReady]);
  return null;
}

/** Let every pending promise callback run. */
const flush = () => act(async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
});

let tree: renderer.ReactTestRenderer | null = null;
async function mount() {
  await act(async () => {
    tree = renderer.create(
      <PermissionsProvider>
        <Probe onValue={report} />
      </PermissionsProvider>,
    );
  });
}

beforeEach(() => {
  mockCacheRead = deferred<string | null>();
  mockApiFetch.mockReset();
  seen = { chiller: false, ready: false };
});
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

describe("Pages by Project Type: cache and server", () => {
  it("keeps the server's answer when the cached copy is read after it", async () => {
    mockApiFetch.mockResolvedValue(answer({ success: true, data: { matrix: matrix(true) } }));
    await mount();
    await flush();
    mockCacheRead.resolve(JSON.stringify(matrix(false)));
    await flush();
    expect(seen.chiller).toBe(true);
  });

  it("lets the server's answer replace a cached copy read first", async () => {
    const server = deferred<unknown>();
    mockApiFetch.mockReturnValue(server.promise);
    await mount();
    mockCacheRead.resolve(JSON.stringify(matrix(false)));
    await flush();
    server.resolve(answer({ success: true, data: { matrix: matrix(true) } }));
    await flush();
    expect(seen.chiller).toBe(true);
  });

  it("uses the cached copy when the server fails", async () => {
    mockApiFetch.mockResolvedValue(answer({ success: false }, false));
    await mount();
    await flush();
    mockCacheRead.resolve(JSON.stringify(matrix(true)));
    await flush();
    expect(seen.chiller).toBe(true);
  });

  it("is ready once the server has answered, before the cache is read", async () => {
    mockApiFetch.mockResolvedValue(answer({ success: true, data: { matrix: matrix(true) } }));
    await mount();
    await flush();
    expect(seen.ready).toBe(true);
  });

  it("is not ready while neither the cache nor the server has answered", async () => {
    mockApiFetch.mockReturnValue(new Promise(() => {}));
    await mount();
    await flush();
    expect(seen.ready).toBe(false);
  });
});

