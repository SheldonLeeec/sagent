import { useEffect, useRef, useState } from 'react'
import { PROTOCOL_VERSION } from '../../shared/protocol'
import { applyMeetingEvent, fromMeetingSnapshot, initialMeeting } from '../runtime/meetingState'
import type { MeetingState } from '../runtime/meetingState'
import { createMeetingClient } from '../runtime/meeting'
import type { Provider, Role } from '../data'
import { loadJson, saveJson } from '../storage'

/**
 * 会议的生命周期：起跑、订阅、回答、停止、恢复。
 *
 * 从 App.tsx 抽出来，因为它和会话、工作区、工作流没有任何关系 ——
 * 它只需要「在哪个工作区、用哪个 provider、有哪些角色」。
 *
 * 本地只存 meetingId，状态一律从服务端拉：两份真相迟早会不一致
 * （服务端还在跑，本地却以为是停的）。
 */

const client = createMeetingClient()

export type UseMeetingOptions = {
  workspaceId: string
  workspaceDir: string
  roles: Role[]
  provider: Provider | undefined
  fallbackModel: string
}

export function useMeeting({ workspaceId, workspaceDir, roles, provider, fallbackModel }: UseMeetingOptions) {
  const [meeting, setMeeting] = useState<MeetingState>(initialMeeting)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => abort.current?.abort(), [])

  const follow = async (meetingId: string, from: number) => {
    abort.current?.abort()
    const controller = new AbortController()
    abort.current = controller

    try {
      for await (const frame of client.events(meetingId, from, controller.signal)) {
        if (frame.kind !== 'meeting') continue
        /* 只剥掉信封字段；`round` 留给事件自己（meeting.round 需要它） */
        const { seq: _seq, ts: _ts, meetingId: _id, ...event } = frame.event
        setMeeting((current) => applyMeetingEvent(current, event))
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      setMeeting((current) => ({ ...current, running: false, hostThinking: false, error: message }))
    }
  }

  /* 刷新恢复：拿回上次的会议 id，从服务端快照重建，还在跑的按 seq 续订 */
  useEffect(() => {
    const id = loadJson<string | null>('sagent-meeting-id', null)
    if (!id) return
    void client.snapshot(id)
      .then((snapshot) => {
        if (!snapshot) return
        setMeeting(fromMeetingSnapshot(snapshot))
        if (snapshot.status === 'running' || snapshot.status === 'waiting_input') {
          void follow(id, snapshot.lastSeq)
        }
      })
      .catch(() => { /* 服务没起来就当没有历史会议 */ })
  }, [])

  useEffect(() => {
    if (meeting.meetingId) saveJson('sagent-meeting-id', meeting.meetingId)
  }, [meeting.meetingId])

  /**
   * 开一场会。
   *
   * `seatIds` 是可选的角色名单：对话里「提议开会」时，模型会给一版建议名单，
   * 用户点确认后要按这份名单开，而不是按上一次会议留下的座位。
   * 不传就沿用当前座位。
   */
  const start = (topic: string, seatIds?: string[]) => {
    const meetingId = `mtg-${Date.now().toString(36)}-${Math.floor(Math.random() * 1000)}`
    const chosen = (seatIds?.length ? seatIds : meeting.seats).filter((id) => id !== 'host')
    const seats = chosen.map((id) => {
      const item = roles.find((roleItem) => roleItem.id === id)
      return { id, name: item?.name ?? id, brief: item?.description }
    })

    setMeeting({ ...initialMeeting, meetingId, topic, seats: ['host', ...chosen], running: true, round: 1 })

    void client
      .start({
        protocol: PROTOCOL_VERSION,
        meetingId,
        workspaceId,
        topic,
        seats,
        providerId: provider?.id ?? 'deepseek',
        model: provider?.defaultModel ?? fallbackModel,
        workspaceDir,
      })
      .then(() => follow(meetingId, 0))
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        setMeeting((current) => ({ ...current, running: false, error: message }))
      })
  }

  const answer = (value: string) => {
    const meetingId = meeting.meetingId
    if (!meetingId) return
    setMeeting((current) => ({
      ...current,
      asking: null,
      running: true,
      log: [...current.log, {
        id: `ans-${Date.now()}`,
        roleId: 'you',
        name: '你',
        round: current.round,
        kind: 'answer',
        text: value,
      }],
    }))
    void client.answer(meetingId, value).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      setMeeting((current) => ({ ...current, running: false, error: message }))
    })
  }

  const stop = () => {
    if (meeting.meetingId) void client.cancel(meeting.meetingId)
  }

  const reset = () => {
    abort.current?.abort()
    abort.current = null
    setMeeting((current) => ({ ...initialMeeting, seats: current.seats }))
  }

  return { meeting, setMeeting, start, answer, stop, reset }
}
