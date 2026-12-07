'use client'

import { useEffect } from 'react'

// The card is rendered after the page streams in, so the browser's own hash jump can miss it.
export function QueueScrollToAnchor() {
  useEffect(() => {
    const go = () => {
      const id = decodeURIComponent(window.location.hash.slice(1))
      if (id) document.getElementById(id)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
    go()
    window.addEventListener('hashchange', go)
    return () => window.removeEventListener('hashchange', go)
  }, [])
  return null
}
