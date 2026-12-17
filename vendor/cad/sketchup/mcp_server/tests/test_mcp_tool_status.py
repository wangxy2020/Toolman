from mcp_server.tools.mcp_tool_status import (
    FAILURE_STATUSES,
    SUCCESS_STATUSES,
    is_failure_status,
    is_success_status,
)


def test_failure_and_success_sets_are_disjoint():
    assert FAILURE_STATUSES.isdisjoint(SUCCESS_STATUSES)


def test_common_execute_outcomes():
    assert is_failure_status("not_executed")
    assert is_failure_status("blocked_by_qa")
    assert is_failure_status("blocked")
    assert is_success_status("passed")
    assert is_success_status("imported")
    assert not is_failure_status("needs_confirmation")
