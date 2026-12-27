#!/usr/bin/env bash
# Check the public controls before a job can request access to the signing environment.
set -euo pipefail
repo="${GITHUB_REPOSITORY:-establishmyass/nyx-sovereign-os}"
root="repos/$repo/environments/android-release"
owner="$(gh api "repos/$repo" --jq '.owner.id')"
gh api "$root" | jq -e --argjson owner "$owner" '
  .deployment_branch_policy.custom_branch_policies == true and
  (.can_admins_bypass != true) and
  any(.protection_rules[]; .type == "required_reviewers" and .prevent_self_review == false and
     (.reviewers | length) > 0 and all(.reviewers[]; .type == "User" and .reviewer.id == $owner))
' >/dev/null || { echo 'Require the owner as sole reviewer, allow self-review and disable administrator bypass.' >&2; exit 1; }
gh api "$root/deployment-branch-policies" | jq -e '
  .total_count == 1 and .branch_policies[0].name == "main" and .branch_policies[0].type == "branch"
' >/dev/null || { echo 'Only main may use android-release.' >&2; exit 1; }
