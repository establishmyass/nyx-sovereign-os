#!/usr/bin/env bash
# Check the public controls before a job can request access to the signing environment.
set -euo pipefail
export GH_HOST=github.com
repo="${GITHUB_REPOSITORY:-establishmyass/nyx-sovereign-os}"
root="repos/$repo/environments/android-release"
owner="$(gh api "repos/$repo" --jq '.owner.id')"
[[ "$owner" =~ ^[1-9][0-9]*$ ]] || { echo 'Missing GitHub repository owner.' >&2; exit 1; }
gh api "$root" | jq -e --argjson owner "$owner" '
  .deployment_branch_policy.custom_branch_policies == true and
  (has("can_admins_bypass") == false or .can_admins_bypass == false) and
  any(.protection_rules[]; .type == "required_reviewers" and .prevent_self_review == false and
     (.reviewers | length) == 1 and .reviewers[0].type == "User" and .reviewers[0].reviewer.id == $owner)
' >/dev/null || { echo 'Require the owner as sole reviewer, allow self-review and disable administrator bypass.' >&2; exit 1; }
gh api "$root/deployment-branch-policies" | jq -e '
  .total_count == 1 and .branch_policies[0].name == "main" and .branch_policies[0].type == "branch"
' >/dev/null || { echo 'Only main may use android-release.' >&2; exit 1; }
