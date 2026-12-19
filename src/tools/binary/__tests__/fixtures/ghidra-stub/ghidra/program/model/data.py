"""Stub of the Ghidra built-in data types the worker maps return types to. Each class has one instance as dataType."""


def _builtin(name):
    cls = type(name, (), {})
    cls.dataType = cls()
    return cls


VoidDataType = _builtin("VoidDataType")
CharDataType = _builtin("CharDataType")
UnsignedCharDataType = _builtin("UnsignedCharDataType")
ByteDataType = _builtin("ByteDataType")
ShortDataType = _builtin("ShortDataType")
UnsignedShortDataType = _builtin("UnsignedShortDataType")
IntegerDataType = _builtin("IntegerDataType")
UnsignedIntegerDataType = _builtin("UnsignedIntegerDataType")
LongDataType = _builtin("LongDataType")
UnsignedLongDataType = _builtin("UnsignedLongDataType")
