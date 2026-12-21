import { redirect } from "next/navigation";

// The Library is the home page (2026-12-21): with the shelves and "pick up
// where you left off" there, the old landing page (how-it-works steps and
// editing tips) only stood between the user and their chapters.
export default function Home() {
  redirect("/library");
}
