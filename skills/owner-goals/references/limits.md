# Owner goals: store limits

A repository whose git directory lies apart from its working tree (`git init --separate-git-dir`) does not share one store between its
main checkout and its worktrees. The main checkout keeps `.omc/owner-goals/` in its working tree; each linked worktree keeps it in
`<git directory>/.omc/owner-goals/`, because git names only that directory as the main worktree. Goals, requests and the story of one
side are not visible from the other. Requests are grouped per store, so a worktree's requests do not join the main checkout's.
