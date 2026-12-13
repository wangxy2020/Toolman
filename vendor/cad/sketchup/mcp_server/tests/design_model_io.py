from mcp_server.resources.design_model_schema import load_design_model


def read_saved_design_model(path):
    data, errors = load_design_model(str(path))
    assert data is not None, errors
    return data
