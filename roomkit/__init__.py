def __getattr__(name):           # lazy, so `python -m roomkit.nav` doesn't pull in the whole pipeline
    if name == "process":
        from .pipeline import process
        return process
    raise AttributeError(name)


__all__ = ["process"]
