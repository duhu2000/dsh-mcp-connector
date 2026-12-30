# Check the actual job graph: readback recovery must never schedule npm publish.
require "yaml"

workflow = YAML.load_file(".github/workflows/release.yml")
jobs = workflow.fetch("jobs")
publish = jobs.fetch("publish")
verify = jobs.fetch("verify")
finish = jobs.fetch("github-release")

def check(condition, message)
  raise message unless condition
end

gate = jobs.fetch("host-gate")
check(gate["uses"] == "./.github/workflows/ci.yml" && gate["if"] == publish["if"] &&
      gate["permissions"] == { "contents" => "read", "actions" => "read" } &&
      !gate.key?("secrets") && publish["needs"] == "host-gate", "Require a read-only host gate before publishing")
publish_steps = publish.fetch("steps")
publish_index = publish_steps.index { |step| step.fetch("run", "").include?("npm publish") }
upload_index = publish_steps.index { |step| step.fetch("uses", "").start_with?("actions/upload-artifact@") }
host_gate = publish_steps.index { |step| step["run"] == "npm run host:check -- --candidate" }
check(host_gate && publish_steps[host_gate].dig("env", "DSH_SOURCE") == '${{ needs.host-gate.outputs.source }}' &&
      publish_index == host_gate + 1 && !publish_steps[host_gate]["if"] &&
      !publish_steps[host_gate]["continue-on-error"], "Require live candidate admission immediately before publication")
check(publish_index && upload_index && upload_index < publish_index, "Preserve the reviewed artifact before npm publish")
sync = jobs.fetch("sync-next")
channels = jobs.fetch("verify-channels")
check(workflow["concurrency"] == { "group" => "npm-release", "queue" => "max" }, "Serialize release tag writes")
check(jobs.select { |_, job| job["permissions"]["id-token"] == "write" }.keys == ["publish", "sync-next"],
      "Isolate npm OIDC permissions")
check(sync["needs"] == ["publish", "verify"] && sync["if"].include?(publish["if"]) &&
      sync["if"].include?("needs.publish.result == 'success'") && sync["if"].include?("needs.verify.result == 'success'") &&
      sync["if"].include?("needs.verify.outputs.stable == 'true'") && sync["if"].include?("needs.verify.outputs.tag == github.ref_name"),
      "Only the initial verified stable tag push can write next")
check(verify.dig("outputs", "stable") == '${{ steps.source.outputs.stable }}' &&
      verify["steps"].any? { |s| s.dig("with", "script")&.include?("core.setOutput('stable', /^v\\d+\\.\\d+\\.\\d+$/.test(tag))") },
      "Exclude prerelease and build tags")
check(sync["steps"].any? { |s| s["run"]&.start_with?("npm install --global npm@11.21.3 ") } &&
      sync["steps"].last.dig("env", "TAG") == '${{ needs.verify.outputs.tag }}' &&
      sync["steps"].last["run"] == 'python3 scripts/release_channels.py sync "${TAG#v}"', "Use OIDC for verified tag updates")
check(channels["needs"] == ["verify", "sync-next"] && channels["if"].include?("needs.verify.result == 'success'") &&
      channels["if"].include?("needs.verify.outputs.stable == 'true'") && channels["if"].include?("needs.sync-next.result == 'skipped'") &&
      channels["permissions"] == verify["permissions"], "Allow read-only stable channel checks during recovery")
check(channels.dig("strategy", "matrix", "registry") == %w[npm npmmirror tencent] &&
      channels.dig("strategy", "fail-fast") == false &&
      channels.dig("env", "SOURCE_RUN") == verify.dig("env", "SOURCE_RUN") &&
      channels["steps"].find { |s| s["uses"]&.start_with?("actions/download-artifact@") } ==
      verify["steps"].find { |s| s["uses"]&.start_with?("actions/download-artifact@") } &&
      channels["steps"].last["run"].include?('release_channels.py check "${TAG#v}" "$REGISTRY" "$archive"'),
      "Compare all three sources independently with the original reviewed package")
check(jobs.select { |_, job| job.fetch("steps", []).any? { |s| s.fetch("run", "").include?("npm publish") } }.keys == ["publish"], "Only the publish job can invoke npm publish")
check(publish["if"] == "github.event_name == 'push' && github.event.created && !github.event.deleted && github.run_attempt == '1'", "Manual dispatches and reruns must never run publish")
check(verify["needs"] == "publish" && verify["if"].include?("github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'"), "Recovery must work from main with publish skipped")
check(verify["permissions"] == { "contents" => "read", "actions" => "read" }, "Verification must be read-only")
check(finish["needs"] == "verify" && finish["if"].include?("needs.verify.result == 'success'") &&
      finish["if"].include?("github.event_name == 'push' || inputs.create_release"), "Release creation requires successful verification and explicit selection for recovery")
index = jobs.fetch("discover-index")
check(index["needs"] == ["verify", "github-release"] && index.fetch("if").include?("needs.github-release.result == 'success'"),
      "Do not propose an index for failed or verification-only releases")
check(index["concurrency"] == { "group" => "discover-index-pr", "queue" => "max" }, "Serialize release index PR updates")
steps = index.fetch("steps")
check(steps.first.dig("with", "ref") == "main", "Generate from main instead of the release tag")
generator = steps.index { |s| s["run"] == "node scripts/build-dsh-plugin-index.mjs" }
guard = steps.index { |s| s["id"] == "eligible" }
pr = steps.last
check(generator && guard && generator < guard && steps[guard].dig("env", "VERIFIED_TAG") == '${{ needs.verify.outputs.tag }}',
      "Check the generated index against the verified tag")
check(pr["if"] == "steps.eligible.outputs.result == 'true'" && pr.fetch("uses").start_with?("peter-evans/create-pull-request@") &&
      pr.dig("with", "base") == "main" && pr.dig("with", "branch") == '${{ env.INDEX_BRANCH }}' &&
      index.dig("env", "INDEX_BRANCH") == "automation/discover-index" && pr.dig("with", "add-paths") == "distribution/dsh-index/index.json",
      "Only propose the index on one review branch")
puts "Release workflow routing and permissions verified"
