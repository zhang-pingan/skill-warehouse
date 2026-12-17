/** Keep the best prefix in a max-heap; count and read eligibility are owned by the caller. */
export class RankedPage {
  constructor(end, compare) { this.end = end; this.compare = compare; this.heap = [] }
  add(item) {
    const heap = this.heap
    if (!this.end) return
    if (heap.length < this.end) {
      heap.push(item)
      let at = heap.length - 1
      while (at) {
        const parent = (at - 1) >>> 1
        if (this.compare(heap[at], heap[parent]) <= 0) break
        ;[heap[at], heap[parent]] = [heap[parent], heap[at]]
        at = parent
      }
      return
    }
    if (this.compare(item, heap[0]) >= 0) return
    heap[0] = item
    let at = 0
    while (at * 2 + 1 < heap.length) {
      let child = at * 2 + 1
      if (child + 1 < heap.length && this.compare(heap[child + 1], heap[child]) > 0) child++
      if (this.compare(heap[child], heap[at]) <= 0) break
      ;[heap[at], heap[child]] = [heap[child], heap[at]]
      at = child
    }
  }
  page(start) { return start >= this.heap.length ? [] : this.heap.sort(this.compare).slice(start) }
}
