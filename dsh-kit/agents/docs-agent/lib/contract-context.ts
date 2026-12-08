/**
 * docs 子 agent 首次输入的契约加载。
 *
 * 原始契约每个 run/turn 只读取一次（包括失败结果），四个阶段只做本地裁剪；
 * 这里不把发布版号放进返回值，也不把“词表覆盖完整”说成输出校验已通过。
 */
import {
  docsStageContract,
  unavailableServerContract,
  type DocsStageContract,
  type ServerContract,
} from "../../../shared/lib/server-contract"

type ContractRead = { contract: ServerContract; readFailed: boolean }
type ContractLoader = () => Promise<ServerContract>

const reads = new Map<string, Promise<ContractRead>>()

export async function loadDocsStageContract(options: {
  cacheKey: string
  stage: string
  loadContract: ContractLoader
}): Promise<DocsStageContract> {
  let pending = reads.get(options.cacheKey)
  if (!pending) {
    pending = (async (): Promise<ContractRead> => {
      try {
        return { contract: await options.loadContract(), readFailed: false }
      } catch {
        return {
          contract: unavailableServerContract(["服务端契约读取失败"]),
          readFailed: true,
        }
      }
    })()
    reads.set(options.cacheKey, pending)
  }
  const { contract, readFailed } = await pending
  return docsStageContract(options.stage, contract, { readFailed })
}

/** 测试隔离：只清进程内的 run 级 Promise 缓存，不影响服务端共享契约缓存。 */
export function clearDocsContractRunCacheForTest(): void {
  reads.clear()
}
