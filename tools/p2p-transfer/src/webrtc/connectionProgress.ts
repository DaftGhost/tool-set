export type ConnectionStepStatus = 'pending' | 'active' | 'done' | 'failed'

export interface ConnectionStepView {
  id: string
  label: string
  detail?: string
  status: ConnectionStepStatus
}

export interface ConnectionProgress {
  mode: 'online' | 'manual'
  slot: 'A' | 'B'
  headline: string
  steps: ConnectionStepView[]
}

function candidateCountText(local: number, remote: number): string {
  return `本机 ${local} 个地址 · 对方 ${remote} 个地址`
}

function applyFailureState(steps: ConnectionStepView[]): ConnectionStepView[] {
  let marked = false
  return steps.map((step) => {
    if (!marked && step.status !== 'done') {
      marked = true
      return { ...step, status: 'failed' }
    }
    if (marked && step.status === 'active') {
      return { ...step, status: 'pending' }
    }
    return step
  })
}

export class ConnectionProgressTracker {
  private mode: 'online' | 'manual' = 'online'
  private slot: 'A' | 'B' = 'A'
  private signalingOpen = false
  private peerOnline = false
  private offerExchanged = false
  private answerExchanged = false
  private localCandidates = 0
  private remoteCandidates = 0
  private iceChecking = false
  private iceConnected = false
  private channelOpen = false
  private manualGathering = false
  private manualReady = false
  private manualAnswerApplied = false
  private failed = false

  reset(mode: 'online' | 'manual', slot: 'A' | 'B'): void {
    this.mode = mode
    this.slot = slot
    this.signalingOpen = false
    this.peerOnline = false
    this.offerExchanged = false
    this.answerExchanged = false
    this.localCandidates = 0
    this.remoteCandidates = 0
    this.iceChecking = false
    this.iceConnected = false
    this.channelOpen = false
    this.manualGathering = false
    this.manualReady = false
    this.manualAnswerApplied = false
    this.failed = false
  }

  prepareNewAttempt(): void {
    this.offerExchanged = false
    this.answerExchanged = false
    this.localCandidates = 0
    this.remoteCandidates = 0
    this.iceChecking = false
    this.iceConnected = false
    this.channelOpen = false
    this.failed = false
  }

  setSignalingOpen(open: boolean): void {
    this.signalingOpen = open
  }

  setPeerOnline(online: boolean): void {
    this.peerOnline = online
  }

  markOfferExchanged(): void {
    this.offerExchanged = true
  }

  markAnswerExchanged(): void {
    this.answerExchanged = true
  }

  setCandidateCounts(local: number, remote: number): void {
    this.localCandidates = local
    this.remoteCandidates = remote
  }

  setIceState(state: RTCIceConnectionState): void {
    if (state === 'checking') {
      this.iceChecking = true
    } else if (state === 'connected' || state === 'completed') {
      this.iceChecking = true
      this.iceConnected = true
    }
  }

  setConnectionConnected(): void {
    this.iceConnected = true
  }

  setChannelOpen(): void {
    this.iceConnected = true
    this.channelOpen = true
    this.failed = false
  }

  setManualGathering(): void {
    this.manualGathering = true
    this.manualReady = false
  }

  setManualReady(): void {
    this.manualGathering = false
    this.manualReady = true
  }

  setManualAnswerApplied(): void {
    this.manualAnswerApplied = true
  }

  markReconnecting(): void {
    this.failed = false
    this.channelOpen = false
    this.iceConnected = false
  }

  markFailed(): void {
    this.failed = true
  }

  reconnectingDetail(): string {
    if (!this.signalingOpen) return '配对服务断线，正在重连信令通道…'
    if (!this.peerOnline) return '对方网络波动，保留名额等待恢复（60 秒）…'
    if (!(this.offerExchanged && this.answerExchanged)) return '对方已上线，正在重新交换加密握手参数…'
    if (!this.iceConnected) {
      return `正在重新探测直连路径（${candidateCountText(this.localCandidates, this.remoteCandidates)}）…`
    }
    return '直连路径已恢复，正在重新打开加密通道…'
  }

  snapshot(): ConnectionProgress {
    let steps: ConnectionStepView[]
    if (this.mode === 'online') {
      steps = this.buildOnlineSteps()
    } else if (this.slot === 'A') {
      steps = this.buildManualInitiatorSteps()
    } else {
      steps = this.buildManualAnswererSteps()
    }

    if (this.failed) steps = applyFailureState(steps)

    const failedStep = steps.find((step) => step.status === 'failed')
    const activeStep = steps.find((step) => step.status === 'active')
    const headline = failedStep
      ? `${failedStep.label}未成功`
      : activeStep
        ? (activeStep.detail ?? activeStep.label)
        : '端到端加密直连已建立'

    return {
      mode: this.mode,
      slot: this.slot,
      headline,
      steps,
    }
  }

  private buildOnlineSteps(): ConnectionStepView[] {
    const handshakeDone = this.offerExchanged && this.answerExchanged
    const counts = candidateCountText(this.localCandidates, this.remoteCandidates)
    const hasAnyCandidates = this.localCandidates > 0 || this.remoteCandidates > 0

    const pairingReady = this.peerOnline && (this.slot === 'A' || this.signalingOpen)
    const pairingStep: ConnectionStepView = pairingReady
      ? {
        id: 'pairing',
        label: '配对就位',
        detail: this.slot === 'A' ? '对方已加入配对房间' : '已进入对方配对房间',
        status: 'done',
      }
      : {
        id: 'pairing',
        label: '配对就位',
        detail: this.slot === 'A'
          ? (!this.signalingOpen ? '正在连接配对服务…' : '已连接配对服务，等待对方扫码或输入配对码')
          : (!this.signalingOpen ? '正在连接配对服务…' : '已加入配对，正在连接对方房间…'),
        status: 'active',
      }

    const handshakeDetail = this.slot === 'A'
      ? (!this.offerExchanged ? '正在生成并发送加密握手邀请…' : '已发送邀请，等待对方加密应答…')
      : (!this.offerExchanged ? '等待发起方发送加密握手邀请…' : '已收到邀请，正在回传加密应答…')

    const handshakeStep: ConnectionStepView = handshakeDone
      ? {
        id: 'handshake',
        label: '交换加密参数',
        detail: '双方加密指纹与会话参数已交换',
        status: 'done',
      }
      : {
        id: 'handshake',
        label: '交换加密参数',
        detail: pairingReady ? handshakeDetail : undefined,
        status: pairingReady ? 'active' : 'pending',
      }

    const iceStep: ConnectionStepView = this.iceConnected
      ? {
        id: 'ice',
        label: '探测直连路径',
        detail: hasAnyCandidates ? `网络直连路径已打通（${counts}）` : '网络直连路径已打通',
        status: 'done',
      }
      : handshakeDone
        ? {
          id: 'ice',
          label: '探测直连路径',
          detail: this.iceChecking
            ? `正在逐一探测双方直连路径（${counts}）`
            : `正在收集并交换双方网络地址（${counts}）`,
          status: 'active',
        }
        : {
          id: 'ice',
          label: '探测直连路径',
          detail: hasAnyCandidates ? counts : undefined,
          status: 'pending',
        }

    const channelStep: ConnectionStepView = this.channelOpen
      ? {
        id: 'channel',
        label: '开启加密通道',
        detail: '端到端加密直连已建立',
        status: 'done',
      }
      : {
        id: 'channel',
        label: '开启加密通道',
        detail: this.iceConnected ? '正在完成端到端加密握手（DTLS/SCTP）…' : undefined,
        status: this.iceConnected ? 'active' : 'pending',
      }

    return [pairingStep, handshakeStep, iceStep, channelStep]
  }

  private buildManualInitiatorSteps(): ConnectionStepView[] {
    const counts = candidateCountText(this.localCandidates, this.remoteCandidates)
    const prepareStep: ConnectionStepView = this.manualReady
      ? {
        id: 'prepare',
        label: '生成本机邀请',
        detail: `已收集本机 ${this.localCandidates} 个地址，邀请二维码已就绪`,
        status: 'done',
      }
      : {
        id: 'prepare',
        label: '生成本机邀请',
        detail: this.manualGathering ? '正在收集本机局域网地址并生成加密指纹…' : undefined,
        status: this.manualGathering ? 'active' : 'pending',
      }

    const exchangeStep: ConnectionStepView = this.manualAnswerApplied
      ? {
        id: 'exchange',
        label: '等待对方回执',
        detail: `已识别回执，载入对方 ${this.remoteCandidates} 个地址`,
        status: 'done',
      }
      : {
        id: 'exchange',
        label: '等待对方回执',
        detail: this.manualReady ? '让对方扫码后，再扫描对方的回执二维码' : undefined,
        status: this.manualReady ? 'active' : 'pending',
      }

    const iceStep: ConnectionStepView = this.iceConnected
      ? {
        id: 'ice',
        label: '探测局域网路径',
        detail: '局域网直连路径已打通',
        status: 'done',
      }
      : {
        id: 'ice',
        label: '探测局域网路径',
        detail: this.manualAnswerApplied ? `正在局域网内探测直连路径（${counts}）` : undefined,
        status: this.manualAnswerApplied ? 'active' : 'pending',
      }

    const channelStep: ConnectionStepView = this.channelOpen
      ? {
        id: 'channel',
        label: '开启加密通道',
        detail: '端到端加密直连已建立',
        status: 'done',
      }
      : {
        id: 'channel',
        label: '开启加密通道',
        detail: this.iceConnected ? '正在完成端到端加密握手（DTLS/SCTP）…' : undefined,
        status: this.iceConnected ? 'active' : 'pending',
      }

    return [prepareStep, exchangeStep, iceStep, channelStep]
  }

  private buildManualAnswererSteps(): ConnectionStepView[] {
    const counts = candidateCountText(this.localCandidates, this.remoteCandidates)
    const prepareStep: ConnectionStepView = this.manualReady
      ? {
        id: 'prepare',
        label: '解析邀请并生成回执',
        detail: `已就绪（${counts}）`,
        status: 'done',
      }
      : {
        id: 'prepare',
        label: '解析邀请并生成回执',
        detail: this.manualGathering ? '正在解析邀请并收集本机局域网地址…' : undefined,
        status: this.manualGathering ? 'active' : 'pending',
      }

    // Must ignore local ice:checking while waiting for initiator to scan the receipt QR.
    const scanCompleted = this.iceConnected || this.channelOpen
    const waitScanStep: ConnectionStepView = scanCompleted
      ? {
        id: 'wait-scan',
        label: '等待发起设备扫码',
        detail: '对方已扫码，局域网直连路径已打通',
        status: 'done',
      }
      : {
        id: 'wait-scan',
        label: '等待发起设备扫码',
        detail: this.manualReady ? '请让发起设备扫描上方回执二维码' : undefined,
        status: this.manualReady ? 'active' : 'pending',
      }

    const channelStep: ConnectionStepView = this.channelOpen
      ? {
        id: 'channel',
        label: '开启加密通道',
        detail: '端到端加密直连已建立',
        status: 'done',
      }
      : {
        id: 'channel',
        label: '开启加密通道',
        detail: this.iceConnected ? '正在完成端到端加密握手（DTLS/SCTP）…' : undefined,
        status: this.iceConnected ? 'active' : 'pending',
      }

    return [prepareStep, waitScanStep, channelStep]
  }
}
