export const DELAY_MS = 150
import { useEffect, useState } from 'react'

export function DelayedLoading({ children }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), DELAY_MS)
    return () => clearTimeout(timer)
  }, [])
  return ready ? children : null
}
