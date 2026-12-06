import { describe, expect, it } from "vitest"
import { discoveredStatus, normalizeDiscoveredTargets } from "./targets"

describe("metadata scope=targets 解析", () => {
  it("唯一命中：归一出 engine 与 applicationId", () => {
    const targets = normalizeDiscoveredTargets([
      { serviceType: "spark", componentId: "spark.driver", ref: { applicationId: "app-1" }, name: "etl_a", state: "COMPLETED" },
    ])

    expect(discoveredStatus(targets)).toBe("ok")
    expect(targets[0].engine).toBe("spark")
    expect(targets[0].refs.applicationId).toBe("app-1")
    expect(targets[0].refs.appId).toBe("app-1")
    expect(targets[0].state).toBe("COMPLETED")
  })

  it("多条命中：返回 ambiguous，保留全部候选", () => {
    const targets = normalizeDiscoveredTargets([
      { serviceType: "spark", componentId: "spark.driver", ref: { applicationId: "app-1" }, name: "etl_a", state: "COMPLETED" },
      { serviceType: "flink", componentId: "flink.jobmanager", ref: { jobId: "job-2" }, name: "etl_b", state: "RUNNING" },
    ])

    expect(discoveredStatus(targets)).toBe("ambiguous")
    expect(targets.map((target) => target.refs.applicationId ?? target.refs.jobId))
      .toEqual(["app-1", "job-2"])
  })
})
