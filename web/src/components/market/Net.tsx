"use client";

import { Component, type ReactNode } from "react";

type Props = { of: string; instead?: ReactNode; children: ReactNode };

/** What breaks in one part of the page stays there, and the others go on. `of` says what the part shows: with something else in it, it
 *  starts again. `instead` stands there meanwhile. */
export class Net extends Component<Props, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  componentDidCatch(error: unknown) {
    console.error("A part of this page could not be shown:", error);
  }

  componentDidUpdate(before: Props) {
    if (this.state.broken && before.of !== this.props.of) this.setState({ broken: false });
  }

  render() {
    const { instead, children } = this.props;
    if (!this.state.broken) return children;
    if (instead !== undefined) return instead;
    return (
      <div className="grid size-full min-h-[90px] flex-1 place-content-center justify-items-center gap-2.5 bg-panel px-4 text-center text-[14px] text-white/75">
        This part cannot be shown right now.
        <button type="button" onClick={() => this.setState({ broken: false })} className="h-[30px] rounded-[7px] border border-white/15 px-3 text-[13px] font-semibold text-white transition-colors hover:border-white/35">
          Try again
        </button>
      </div>
    );
  }
}
