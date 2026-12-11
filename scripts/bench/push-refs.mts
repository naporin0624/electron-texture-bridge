/** One line of git's pre-push stdin. */
export type PushRef = {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
};

const ZERO_SHA = /^0+$/;

const parseLine = (line: string): readonly PushRef[] => {
  const [localRef, localSha, remoteRef, remoteSha, ...rest] = line.trim().split(/\s+/);
  if (
    localRef === undefined ||
    localSha === undefined ||
    remoteRef === undefined ||
    remoteSha === undefined ||
    rest.length > 0
  )
    return [];
  return [{ localRef, localSha, remoteRef, remoteSha }];
};

export const parsePushRefs = (stdin: string): readonly PushRef[] =>
  stdin.split("\n").flatMap(parseLine);

const isDeletion = (ref: PushRef): boolean => ZERO_SHA.test(ref.localSha);
const isTag = (ref: PushRef): boolean =>
  ref.localRef.startsWith("refs/tags/") || ref.remoteRef.startsWith("refs/tags/");
const isMain = (ref: PushRef): boolean => ref.remoteRef === "refs/heads/main";

export const selectBenchRefs = (refs: readonly PushRef[]): readonly PushRef[] =>
  refs.filter((ref) => !isDeletion(ref) && !isTag(ref) && !isMain(ref));

export type HeadPartition = {
  /** The first ref at HEAD; the bench measures the working tree, so only it can be measured. */
  readonly measured: PushRef | undefined;
  readonly skipped: readonly PushRef[];
};

export const partitionByHead = (refs: readonly PushRef[], headSha: string): HeadPartition => ({
  measured: refs.find((ref) => ref.localSha === headSha),
  skipped: refs.filter((ref) => ref.localSha !== headSha),
});
